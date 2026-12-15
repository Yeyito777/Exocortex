/** A seekable, fast-start MP4 for short clips too dense for a home uplink.
 * The SSH session carries binary video once. Only the local st-play sees
 * terminal flow control, and a replay uses the finished file. */
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import type { VideoRef } from "@exocortex/shared/messages";
import { validateSshAlias } from "@exocortex/shared/ssh-transport";
import { sshControlPath } from "./ssh-mux";

const MAX_BYTES = 16 * 1024 * 1024;
export function needsPreview(ref: VideoRef): boolean {
  const ms = ref.durationMs ?? 0;
  return !ref.mediaType.startsWith("audio/") && ms > 0 && ms <= 30_000
    && ref.sizeBytes > 1024 * 1024 && ref.sizeBytes * 8 / ms > 5000;
}

// The remote login shell sees only "sh -s". The script gets one quoted
// absolute attachment path, and checks the source before running ffmpeg.
export function previewScript(ref: VideoRef): string {
  const ext = posix.extname(ref.path);
  if (!/^[a-f0-9]{64}$/.test(ref.id) || !/^\.[a-z0-9]+$/.test(ext) ||
      !ref.path.startsWith("/") || /[\x00-\x1f\x7f]/.test(ref.path) ||
      !ref.path.endsWith(`/attachments/${ref.id}${ext}`)) throw new Error("invalid video path");
  return `set -eu
src='${ref.path.replaceAll("'", "'\\''")}'
if command -v sha256sum >/dev/null; then hash=$(sha256sum < "$src"); else hash=$(shasum -a 256 < "$src"); fi
[ "\${hash%% *}" = "${ref.id}" ]
out=$(mktemp "$HOME/.exo-video.XXXXXXXX")
trap 'rm -f "$out"' EXIT
encode() {
  ffmpeg -nostdin -v error -y "$@" -map 0:v:0 -map '0:a:0?' -map_metadata -1 -fpsmax 30 -g 45 \\
    -maxrate 3200k -bufsize 1600k -c:a aac -ac 2 -b:a 128k -t 31 -movflags faststart -f mp4 "$out"
}
scale='w=min(1280\\,iw):h=min(960\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2'
if [ -r /dev/dri/renderD128 ] && encode -vaapi_device /dev/dri/renderD128 -threads 4 -protocol_whitelist file -i "$src" \\
    -vf "format=nv12,hwupload,scale_vaapi=$scale" -c:v h264_vaapi -b:v 3000k; then :
else
  encode -threads 4 -protocol_whitelist file -i "$src" -vf "scale=$scale" -c:v libx264 -threads 6 -preset veryfast -crf 20 -pix_fmt yuv420p
fi
wc -c < "$out"
cat "$out"
`;
}

/** Feed st-play before the last bytes arrive. ffmpeg needs a known
 * length and byte ranges for seeks. Never expose a filesystem path. */
export class PreviewBuffer {
  private data = Buffer.alloc(0);
  private received = 0;
  private header = "";
  private started = 0;
  private changed = Promise.withResolvers<void>();
  private available = Promise.withResolvers<boolean>();
  readonly ready = this.available.promise;
  private failed = false;

  get complete(): boolean { return !!this.received && this.received === this.data.length; }

  append(chunk: Uint8Array): void {
    if (!this.data.length) {
      const end = chunk.indexOf(10);
      this.header += Buffer.from(chunk.subarray(0, end < 0 ? chunk.length : end)).toString();
      if (this.header.length > 32) throw new Error("invalid preview header");
      if (end < 0) return;
      const size = Number(this.header);
      if (!Number.isSafeInteger(size) || size < 32 || size > MAX_BYTES) throw new Error("invalid preview size");
      this.data = Buffer.alloc(size);
      this.started = performance.now();
      chunk = chunk.subarray(end + 1);
    }
    this.data.set(chunk, this.received);
    this.received += chunk.length;
    this.changed.resolve();
    this.changed = Promise.withResolvers<void>();
  }

  /** Allow for bursts, and wait longer when the link is slower than playback. */
  checkLead(durationMs: number): void {
    if (!this.received) return;
    const fraction = this.received / this.data.length;
    const remainingMs = (performance.now() - this.started) * (1 - fraction) / fraction;
    if (fraction * durationMs >= 1300 && remainingMs < durationMs * 0.8) this.available.resolve(true);
  }

  finish(): Buffer {
    if (!this.complete) throw new Error("incomplete preview");
    this.available.resolve(true);
    return this.data;
  }

  fail(): void {
    this.failed = true;
    this.available.resolve(false);
    this.changed.resolve();
  }

  async serve(): Promise<{ url: string; close(): void }> {
    const path = "/" + randomUUID() + ".mp4";
    const server = createServer(async (req, res) => {
      if (req.url !== path || req.method !== "GET") return void res.writeHead(404).end();
      const size = this.data.length;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
      let pos = Number(range?.[1] ?? 0);
      const end = range?.[2] ? Math.min(size, Number(range[2]) + 1) : size;
      if (pos >= end) return void res.writeHead(416).end();
      res.writeHead(range ? 206 : 200, {
        "Accept-Ranges": "bytes", "Content-Type": "video/mp4", "Content-Length": end - pos,
        ...(range ? { "Content-Range": `bytes ${pos}-${end - 1}/${size}` } : {}),
      });
      while (pos < end && !res.destroyed) {
        if (this.failed) return res.destroy();
        if (pos >= this.received) {
          await this.changed.promise;
          continue;
        }
        const next = Math.min(end, this.received);
        res.write(this.data.subarray(pos, next));
        pos = next;
      }
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("preview listener unavailable");
    return {
      url: `http://127.0.0.1:${address.port}${path}`,
      close() { server.close(); server.closeAllConnections(); },
    };
  }
}

export async function downloadPreview(alias: string, ref: VideoRef, buffer: PreviewBuffer, signal: AbortSignal): Promise<Buffer> {
  if (validateSshAlias(alias)) throw new Error("invalid SSH host");
  const script = previewScript(ref);
  const master = sshControlPath(alias);
  const socket = master && existsSync(master) ? master.replaceAll("%", "%%") : "none";
  const child = Bun.spawn(["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
    "-o", "ControlMaster=no", "-o", "ControlPath=" + socket, "--", alias, "sh", "-s"], {
    stdin: Buffer.from(script), stdout: "pipe", stderr: "ignore", signal, timeout: 90_000,
  });
  try {
    for await (const chunk of child.stdout) {
      buffer.append(chunk);
      buffer.checkLead(ref.durationMs!);
    }
    if (await child.exited !== 0) throw new Error("preview unavailable");
    return buffer.finish();
  } finally {
    if (child.exitCode === null) child.kill();
  }
}
