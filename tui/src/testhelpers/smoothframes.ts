import { smoothScrollerFor } from "../smoothscroll";
import { render } from "../render";
import type { RenderState } from "../state";

/** Everything one render writes to the terminal. */
export function captureRender(state: RenderState): string {
  let out = "";
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    render(state);
  } finally {
    process.stdout.write = write;
  }
  return out;
}

/** Eased moves (OSC 2032 ; m ; dA ; B ; D with B != 0): a glide. */
export const glides = (out: string) => [...out.matchAll(/\x1b\]2032;m;-?\d+;(-?\d+);\d+\x1b\\/g)].filter(match => match[1] !== "0");

/** Keep every 4 ms sample while the glide is moving and a follow-up frame
 * at rest. Once settled, skip duplicate idle paints up to the final frame. */
export function captureGlide(state: RenderState, ms: number, advance: (dt: number) => void, feed: (frame: string) => void): string {
  const smooth = smoothScrollerFor(state);
  let out = captureRender(state);
  feed(out);
  for (let t = 0; t < ms;) {
    const dt = t > 0 && !smooth?.busy() && !smooth?.needsLayout() ? ms - t : 4;
    t += dt;
    advance(dt);
    const next = captureRender(state);
    feed(next);
    out += next;
  }
  return out;
}
