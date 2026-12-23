/**
 * The TUI is a few hundred source files, and reading and compiling them was
 * most of its start. A start from source therefore leaves a compiled copy in
 * tui/dist for the next one. The copy's name is a hash of the sources it was
 * made from (each file's name, size and time), of where they are (their paths
 * are compiled in) and of Bun's version, so an edited, updated or moved
 * checkout never runs an old one: it starts from source again.
 */
import { readdirSync, rmSync, statSync } from "node:fs";
import { open, readdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const BUILD_DELAY_MS = 10_000;

/** Where the copy of the sources as they are now is, or would be. */
export function bundlePath(root = ROOT): string {
  const hash = new Bun.CryptoHasher("sha1").update(`${Bun.version} ${process.platform} ${process.arch} ${root}\n`);
  const add = (path: string) => {
    const { size, mtimeMs } = statSync(join(root, path));
    hash.update(`${path} ${size} ${mtimeMs}\n`);
  };
  for (const dir of ["tui/src", "shared/src"]) {
    const files = readdirSync(join(root, dir), { recursive: true, encoding: "utf8" });
    for (const file of files.sort()) if (file.endsWith(".ts") && !file.endsWith(".test.ts")) add(join(dir, file));
  }
  add("bun.lock");
  return join(root, "tui/dist", `tui-${hash.digest("hex").slice(0, 16)}.js`);
}

/**
 * Run the copy. False when there is none or it cannot be loaded: that one is
 * dropped, and the caller starts from source. An empty file would load as
 * nothing. A damaged .jsc needs no care: Bun checks it and compiles the .js.
 */
export async function loadBundle(path: string): Promise<boolean> {
  const size = statSync(path, { throwIfNoEntry: false })?.size;
  if (size === undefined) return false;
  try {
    if (size === 0) throw new Error("empty");
    await import(path);
    return true;
  } catch {
    for (const file of [path, `${path}.jsc`]) rmSync(file, { force: true });
    return false;
  }
}

/** Compile the sources to `path` at the lowest priority, in place of older copies. */
export async function buildBundle(path: string, root = ROOT): Promise<void> {
  const dist = join(root, "tui/dist");
  const work = join(dist, `.build-${process.pid}`);
  try {
    const build = Bun.spawn(["nice", "-n", "19", process.execPath, "build", "--target=bun", "--format=cjs", "--bytecode", "--external=sharp", `--outdir=${work}`, join(root, "tui/src/start.ts")],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    build.unref();
    // Edited meanwhile: which version was compiled is unknown.
    if (await build.exited !== 0 || bundlePath(root) !== path) return;
    for (const name of await readdir(dist)) if (name.startsWith("tui-")) await rm(join(dist, name), { force: true });
    // The sources last: a start in between finds no copy rather than half of one.
    for (const [from, to] of [["start.js.jsc", `${path}.jsc`], ["start.js", path]] as const) {
      const file = await open(join(work, from), "r+");
      await file.sync(); // An empty copy after a power cut would keep the TUI from starting.
      await file.close();
      await rename(join(work, from), to);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Once the TUI has settled. Without a copy it starts from source, so a failure only costs time. */
export function buildBundleLater(path: string): void {
  setTimeout(() => void buildBundle(path).catch(() => {}), BUILD_DELAY_MS).unref();
}
