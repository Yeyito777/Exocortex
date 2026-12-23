import { job } from "./freeze-monitor";
import { runMagick } from "./attachments";

const BARS = 128;
const RATE = 8000;

/** Fold adjacent peaks as the stream grows. Memory stays fixed even without a duration tag. */
async function peaksFrom(samples: ReadableStream<Uint8Array>): Promise<{ bars: number[]; durationMs: number }> {
  const peaks = new Uint8Array(BARS * 16);
  let count = 0;
  let span = 1;
  for await (const chunk of samples) {
    for (let i = 0; i < chunk.length; i++) {
      if (count === span * peaks.length) {
        for (let j = 0; j < peaks.length / 2; j++) peaks[j] = Math.max(peaks[j * 2], peaks[j * 2 + 1]);
        peaks.fill(0, peaks.length / 2);
        span *= 2;
      }
      const bin = Math.floor(count++ / span);
      peaks[bin] = Math.max(peaks[bin], Math.abs(chunk[i] - 128));
    }
  }
  if (!count) throw new Error("no decodable audio samples");
  const bins = Math.ceil(count / span);
  const bars = Array.from({ length: BARS }, (_, i) => Math.max(...peaks.subarray(
    Math.floor(i * bins / BARS), Math.ceil((i + 1) * bins / BARS),
  )));
  return { bars, durationMs: Math.round(count * 1000 / RATE) };
}

/** The preview stays in place during playback. Only AAC packets cross the terminal. */
export async function audioWaveform(path: string): Promise<{ poster: Buffer; durationMs: number }> {
  const proc = job("start ffmpeg", () => Bun.spawn(["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-map", "0:a:0",
    "-ac", "1", "-ar", String(RATE), "-f", "u8", "-"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
  const timer = setTimeout(() => proc.kill("SIGKILL"), 60_000);
  try {
    const [{ bars, durationMs }, code, error] = await Promise.all([
      peaksFrom(proc.stdout), proc.exited, new Response(proc.stderr).text(),
    ]);
    if (code !== 0) throw new Error(error.trim().split("\n").at(-1) || "could not decode audio");
    const peak = Math.max(1, ...bars);
    const draw = bars.map((value, i) => {
      const h = Math.max(2, Math.round(43 * Math.sqrt(value / peak)));
      const x = 6 * i + 1;
      const color = `rgb(${100 + Math.round(i * 0.45)},${214 - Math.round(i * 0.45)},240)`;
      return `fill '${color}' roundrectangle ${x},${48 - h} ${x + 3},${47 + h} 2,2`;
    });
    const poster = await runMagick(["-size", "768x96", "xc:none", "-draw", draw.join(" "), "-strip", "png:-"], Buffer.alloc(0));
    return { poster, durationMs };
  } finally {
    clearTimeout(timer);
  }
}
