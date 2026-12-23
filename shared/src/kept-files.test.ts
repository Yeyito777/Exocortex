import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetKeptFile, keepFilesInMemory, readKeptFile, stopKeepingFiles } from "./kept-files";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "exo-kept-files-"));
  path = join(dir, "config.json");
  keepFilesInMemory();
});
afterEach(() => {
  stopKeepingFiles();
  rmSync(dir, { recursive: true, force: true });
});

async function untilRead(text: string | null): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (readKeptFile(path) !== text) {
    if (Date.now() > deadline) throw new Error(`still ${JSON.stringify(readKeptFile(path))}`);
    await Bun.sleep(2);
  }
}

test("a kept file follows an edit, a replacement, a deletion and a creation", async () => {
  expect(readKeptFile(path)).toBeNull();
  writeFileSync(path, "one");
  await untilRead("one");
  writeFileSync(path, "two");
  await untilRead("two");
  writeFileSync(`${path}.tmp`, "three");
  renameSync(`${path}.tmp`, path);
  await untilRead("three");
  rmSync(path);
  await untilRead(null);
});

test("it is read once while nothing changes, and again right after being forgotten", () => {
  writeFileSync(path, "one");
  expect(readKeptFile(path)).toBe("one");
  // No event is delivered before this function returns to the event loop.
  writeFileSync(path, "two");
  expect(readKeptFile(path)).toBe("one");
  forgetKeptFile(path);
  expect(readKeptFile(path)).toBe("two");
});

test("a change the watch cannot see is found by the look every few seconds", async () => {
  const elsewhere = mkdtempSync(join(tmpdir(), "exo-kept-target-"));
  const realNow = Date.now;
  try {
    const target = join(elsewhere, "target");
    writeFileSync(target, "one");
    symlinkSync(target, path);
    expect(readKeptFile(path)).toBe("one");
    writeFileSync(target, "changed");
    utimesSync(target, 1, 1);
    await Bun.sleep(20);
    expect(readKeptFile(path)).toBe("one");
    Date.now = () => realNow() + 6_000;
    readKeptFile(path); // looks
    await Bun.sleep(20);
    expect(readKeptFile(path)).toBe("changed");
  } finally {
    Date.now = realNow;
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("without keepFilesInMemory every read is from the file", () => {
  stopKeepingFiles();
  writeFileSync(path, "one");
  expect(readKeptFile(path)).toBe("one");
  writeFileSync(path, "two");
  expect(readKeptFile(path)).toBe(readFileSync(path, "utf8"));
});
