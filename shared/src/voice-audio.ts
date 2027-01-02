/**
 * Voice recordings on the wire: 16-bit PCM WAV, or the same speech as an
 * IMA ADPCM WAV, a quarter of the size, for phones on slow links. Mono only.
 */

export interface VoiceAudio {
  sampleRate: number;
  samples: Int16Array;
}

const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060,
  1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484,
  7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];
const INDEX = [-1, -1, -1, -1, 2, 4, 6, 8];
const IMA_ADPCM = 0x11;
const BLOCK_BYTES = 512;

const clampIndex = (i: number) => (i < 0 ? 0 : i > 88 ? 88 : i);
const clamp16 = (v: number) => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);

/** The change one 4-bit code makes at a step size. */
function delta(code: number, step: number): number {
  let d = step >> 3;
  if (code & 4) d += step;
  if (code & 2) d += step >> 1;
  if (code & 1) d += step >> 2;
  return code & 8 ? -d : d;
}

/** Parse a mono PCM16 or IMA ADPCM WAV; null for anything else. */
export function readVoiceWav(bytes: Uint8Array): VoiceAudio | null {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (bytes.length < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let format = 0;
  let sampleRate = 0;
  let block = 0;
  let total = Infinity;
  for (let o = 12; o + 8 <= bytes.length;) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === "fmt ") {
      if (body + 16 > bytes.length) return null;
      format = v.getUint16(body, true);
      sampleRate = v.getUint32(body + 4, true);
      block = v.getUint16(body + 12, true);
      const bits = v.getUint16(body + 14, true);
      if (v.getUint16(body + 2, true) !== 1 || !sampleRate) return null;
      if (!(format === 1 && bits === 16) && !(format === IMA_ADPCM && bits === 4 && block > 4)) return null;
    } else if (id === "fact" && body + 4 <= bytes.length) {
      total = v.getUint32(body, true);
    } else if (id === "data") {
      if (!format) return null;
      // A recorder stopped abruptly can leave the size unset.
      const end = Math.min(bytes.length, size ? body + size : bytes.length);
      if (format === 1) {
        const samples = new Int16Array((end - body) >> 1);
        for (let i = 0; i < samples.length; i++) samples[i] = v.getInt16(body + i * 2, true);
        return { sampleRate, samples };
      }
      return { sampleRate, samples: decode(bytes, v, body, end, block, total) };
    }
    o = body + size + (size & 1);
  }
  return null;
}

function decode(bytes: Uint8Array, v: DataView, start: number, end: number, block: number, total: number): Int16Array {
  const perBlock = (block - 4) * 2 + 1;
  const samples = new Int16Array(Math.min(total, Math.ceil((end - start) / block) * perBlock));
  let n = 0;
  for (let o = start; o + 4 <= end && n < samples.length; o += block) {
    let value = v.getInt16(o, true);
    let index = clampIndex(bytes[o + 2]);
    samples[n++] = value;
    for (let b = o + 4, stop = Math.min(o + block, end); b < stop; b++) {
      for (const code of [bytes[b] & 15, bytes[b] >> 4]) {
        value = clamp16(value + delta(code, STEPS[index]));
        index = clampIndex(index + INDEX[code & 7]);
        if (n < samples.length) samples[n++] = value;
      }
    }
  }
  return n === samples.length ? samples : samples.slice(0, n);
}

function header(format: number, fmtSize: number, dataBytes: number, extra: number): { out: Uint8Array; v: DataView; data: number } {
  const out = new Uint8Array(12 + 8 + fmtSize + extra + 8 + dataBytes);
  const v = new DataView(out.buffer);
  const write = (o: number, s: string) => { for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i); };
  write(0, "RIFF");
  v.setUint32(4, out.length - 8, true);
  write(8, "WAVE");
  write(12, "fmt ");
  v.setUint32(16, fmtSize, true);
  v.setUint16(20, format, true);
  v.setUint16(22, 1, true);
  const data = out.length - dataBytes;
  write(data - 8, "data");
  v.setUint32(data - 4, dataBytes, true);
  if (extra) write(20 + fmtSize, "fact");
  return { out, v, data };
}

export function pcmVoiceWav({ sampleRate, samples }: VoiceAudio): Uint8Array {
  const { out, v, data } = header(1, 16, samples.length * 2, 0);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(data + i * 2, samples[i], true);
  return out;
}

export function adpcmVoiceWav({ sampleRate, samples }: VoiceAudio): Uint8Array {
  const perBlock = (BLOCK_BYTES - 4) * 2 + 1;
  const blocks = Math.ceil(samples.length / perBlock);
  const { out, v, data } = header(IMA_ADPCM, 20, blocks * BLOCK_BYTES, 12);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, Math.round(sampleRate * BLOCK_BYTES / perBlock), true);
  v.setUint16(32, BLOCK_BYTES, true);
  v.setUint16(34, 4, true);
  v.setUint16(36, 2, true);
  v.setUint16(38, perBlock, true);
  v.setUint32(44, 4, true);
  v.setUint32(48, samples.length, true);
  let index = 0;
  for (let b = 0; b < blocks; b++) {
    const o = data + b * BLOCK_BYTES;
    let value = samples[b * perBlock];
    v.setInt16(o, value, true);
    out[o + 2] = index;
    for (let i = 1; i < perBlock; i++) {
      const step = STEPS[index];
      let diff = (samples[b * perBlock + i] ?? 0) - value;
      let code = 0;
      if (diff < 0) { code = 8; diff = -diff; }
      if (diff >= step) { code |= 4; diff -= step; }
      if (diff >= step >> 1) { code |= 2; diff -= step >> 1; }
      if (diff >= step >> 2) code |= 1;
      value = clamp16(value + delta(code, step));
      index = clampIndex(index + INDEX[code & 7]);
      out[o + 4 + ((i - 1) >> 1)] |= i & 1 ? code : code << 4;
    }
  }
  return out;
}

export const voiceMs = ({ sampleRate, samples }: VoiceAudio) => Math.round(samples.length / sampleRate * 1000);

/** The speech's shape for a player: one base-36 digit per bar, the loudest `z`. */
export function voiceLevels({ samples }: VoiceAudio, bars = 40): string {
  const rms: number[] = [];
  for (let b = 0; b < bars; b++) {
    const from = Math.floor(b * samples.length / bars);
    const to = Math.floor((b + 1) * samples.length / bars);
    let sum = 0;
    for (let i = from; i < to; i++) sum += samples[i] * samples[i];
    rms.push(to > from ? Math.sqrt(sum / (to - from)) : 0);
  }
  // Silence stays flat: normalise against speech, not against room noise.
  const top = Math.max(300, ...rms);
  return rms.map(level => Math.round(level / top * 35).toString(36)).join("");
}
