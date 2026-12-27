import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What an install ID looks like (ClientHostInfo.installId). */
export const INSTALL_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** Only a missing or visibly invalid file can be replaced. */
function readInstallId(path: string): string | null | undefined {
  try {
    const id = readFileSync(path, "utf8").trim();
    return INSTALL_ID_PATTERN.test(id) ? id : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

/** Concurrent starts must announce the same ID, including when repairing an empty file. */
export function loadInstallId(path: string): string | null {
  const existing = readInstallId(path);
  if (existing !== null) return existing ?? null;

  const pending = `${path}.pending`;
  let stage: string | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true });
    stage = mkdtempSync(`${path}.tmp-`);
    const candidate = randomBytes(8).toString("hex");
    writeFileSync(join(stage, candidate), `${candidate}\n`, { mode: 0o600 });

    // A directory rename cannot replace a nonempty directory. All starters
    // see one complete candidate and any can finish it, even after a crash.
    try { renameSync(stage, pending); stage = undefined; }
    catch { /* another start may have published its candidate */ }

    // Recheck AFTER choosing the candidate. If another process promotes it
    // first, our rename fails: its unique filename cannot name a later one.
    const [selected] = readdirSync(pending);
    if (selected && /^[0-9a-f]{16}$/.test(selected)) {
      const source = join(pending, selected);
      if (readInstallId(path) === null) renameSync(source, path);
      else unlinkSync(source);
    }
  } catch { /* already promoted by another start, or not writable */ }
  finally {
    if (stage) try { rmSync(stage, { recursive: true, force: true }); } catch { /* best effort */ }
    try { rmdirSync(pending); } catch { /* absent or still in use */ }
  }
  return readInstallId(path) ?? null;
}
