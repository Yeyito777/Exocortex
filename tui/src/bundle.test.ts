import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, bundlePath } from "./bundle";

let root: string;
const source = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tui-bundle-"));
  source("bun.lock", "");
  source("shared/src/word.ts", `export const word = "one";`);
  source("tui/src/main.ts", `import { resolve } from "node:path"; import { word } from "../../shared/src/word"; console.log(word, resolve(import.meta.dir, "../.."), new URL("./x.ts", import.meta.url).pathname);`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** As launch.ts does, printing "from source" where it would start from there. */
function run(path: string): string {
  const child = Bun.spawnSync([process.execPath, "-e", `import { loadBundle } from ${JSON.stringify(join(import.meta.dir, "bundle.ts"))};
    if (!await loadBundle(${JSON.stringify(path)})) console.log("from source");`], { timeout: 10_000 });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return child.stdout.toString().trim();
}

test("the copy runs, finds the checkout and its files, and stops being used when a source changes", async () => {
  const first = bundlePath(root);
  await buildBundle(first, root);
  expect(run(first)).toBe(`one ${root} ${root}/tui/src/x.ts`);
  source("tui/src/word.test.ts", "");
  expect(bundlePath(root)).toBe(first);

  source("shared/src/word.ts", `export const word = "three";`);
  const second = bundlePath(root);
  expect(second).not.toBe(first);
  expect(existsSync(second)).toBe(false);
  await buildBundle(second, root);
  expect(run(second)).toBe(`three ${root} ${root}/tui/src/x.ts`);
  expect(readdirSync(join(root, "tui/dist")).sort()).toEqual([second, `${second}.jsc`].map(path => path.slice(join(root, "tui/dist").length + 1)).sort());
}, 30_000);

test("a damaged copy never keeps the TUI from starting", async () => {
  const path = bundlePath(root), jsc = `${path}.jsc`;
  await buildBundle(path, root);
  const [code, compiled] = [readFileSync(path), readFileSync(jsc)];
  const good = `one ${root} ${root}/tui/src/x.ts`;
  // Bun notices a damaged compiled part and uses the code.
  const flipped = Buffer.from(compiled);
  flipped[flipped.length >> 1]! ^= 0xff;
  for (const bad of [flipped, compiled.subarray(0, compiled.length >> 1), Buffer.alloc(0)]) {
    writeFileSync(jsc, bad);
    expect(run(path)).toBe(good);
  }
  for (const bad of [code.subarray(0, code.length >> 1), Buffer.alloc(0)]) {
    writeFileSync(path, bad);
    writeFileSync(jsc, compiled);
    expect(run(path)).toBe("from source");
    expect([existsSync(path), existsSync(jsc)]).toEqual([false, false]);
  }
  expect(run(path)).toBe("from source");
}, 30_000);

test("sources that do not build, or changed while building, leave no copy", async () => {
  source("tui/src/main.ts", "export const = ;");
  const broken = bundlePath(root);
  await buildBundle(broken, root);
  expect(existsSync(broken)).toBe(false);
  source("tui/src/main.ts", "console.log(1);");
  await buildBundle(broken, root);
  expect(existsSync(broken)).toBe(false);
}, 30_000);
