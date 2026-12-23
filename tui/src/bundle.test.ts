import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, bundlePath } from "./bundle";

const root = mkdtempSync(join(tmpdir(), "tui-bundle-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const source = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
source("bun.lock", "");
source("shared/src/word.ts", `export const word = "one";`);
source("tui/src/start.ts", `import { word } from "../../shared/src/word"; void import("./main").then(({ say }) => say(word));`);
source("tui/src/main.ts", `import { resolve } from "node:path"; export const say = (word: string) => console.log(word, resolve(import.meta.dir, "../.."), new URL("./x.ts", import.meta.url).pathname);`);
const run = (path: string) => Bun.spawnSync([process.execPath, "-e", `await import(${JSON.stringify(path)})`]).stdout.toString().trim();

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

test("sources that do not build, or changed while building, leave no copy", async () => {
  source("tui/src/main.ts", "export const = ;");
  const broken = bundlePath(root);
  await buildBundle(broken, root);
  expect(existsSync(broken)).toBe(false);
  source("tui/src/main.ts", "export const say = console.log;");
  await buildBundle(broken, root);
  expect(existsSync(broken)).toBe(false);
}, 30_000);
