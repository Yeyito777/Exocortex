import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundFile } from "./backgroundfile";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "background-file-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
async function saved(file: BackgroundFile): Promise<void> {
  const until = performance.now() + 2000;
  while ((file as unknown as { writing: boolean }).writing) {
    if (performance.now() > until) throw new Error("file operation did not settle");
    await new Promise(resolve => setImmediate(resolve));
  }
  expect(file.unsaved).toBeUndefined();
}

test("a save does not touch the disk on the caller's turn, and the newest contents win", async () => {
  const path = join(tempDir(), "sub", "file.json");
  const file = new BackgroundFile(path);
  for (let i = 0; i < 50; i++) file.save(`version ${i}`);
  expect(existsSync(path)).toBe(false);
  await saved(file);
  expect(readFileSync(path, "utf8")).toBe("version 49");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  file.save(null);
  await saved(file);
  expect(readdirSync(join(path, ".."))).toEqual([]);
});

test("an exit during a write leaves the newest contents, whatever the write had reached", async () => {
  for (let ticks = 0; ticks < 12; ticks++) {
    const dir = tempDir();
    const path = join(dir, "file.json");
    const file = new BackgroundFile(path);
    file.save("older");
    for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve));
    file.save("newest");
    file.flushSync();
    expect(readFileSync(path, "utf8")).toBe("newest");
    await saved(file);
    expect(readFileSync(path, "utf8")).toBe("newest");
  }
});

test("an old removal cannot erase a newer draft flushed at exit", async () => {
  for (const existed of [true, false]) {
    for (let ticks = 0; ticks < 8; ticks++) {
      const dir = tempDir();
      const path = join(dir, "file.json");
      if (existed) writeFileSync(path, "sent");
      const file = new BackgroundFile(path);
      file.save(null);
      for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve));
      file.save("new draft");
      file.flushSync();
      await saved(file);
      expect(readdirSync(dir)).toEqual(["file.json"]);
      expect(readFileSync(path, "utf8")).toBe("new draft");
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  }
});

test("an exit just after the file was emptied leaves none", async () => {
  const dir = tempDir();
  const file = new BackgroundFile(join(dir, "file.json"));
  file.save("text");
  file.save(null);
  file.flushSync();
  await saved(file);
  expect(existsSync(join(dir, "file.json"))).toBe(false);
});

test("saves after a flush still land", async () => {
  const path = join(tempDir(), "file.json");
  const file = new BackgroundFile(path);
  for (let i = 0; i < 20; i++) {
    file.save(`flushed ${i}`);
    file.flushSync();
    file.save(i % 2 ? null : `after ${i}`);
    await saved(file);
    expect(existsSync(path) ? readFileSync(path, "utf8") : null).toBe(i % 2 ? null : `after ${i}`);
  }
});
