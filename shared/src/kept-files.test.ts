import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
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
  const deadline = performance.now() + 2_000;
  while (readKeptFile(path) !== text) {
    if (performance.now() > deadline) throw new Error(`expected ${JSON.stringify(text)}, still ${JSON.stringify(readKeptFile(path))}`);
    await Bun.sleep(2);
  }
}

// A create followed immediately by an edit can deliver just one change event.
// Likewise for replacement and deletion (both rename events). Give each watch
// one mutation so these cases must pass without the five-second fallback.
test("a watch notices creation of a missing file", async () => {
  expect(readKeptFile(path)).toBeNull();
  writeFileSync(path, "one");
  await untilRead("one");
});

test("a watch notices an edit", async () => {
  writeFileSync(path, "one");
  expect(readKeptFile(path)).toBe("one");
  writeFileSync(path, "two");
  await untilRead("two");
});

test("a watch notices an atomic replacement", async () => {
  writeFileSync(path, "one");
  writeFileSync(`${path}.tmp`, "two");
  expect(readKeptFile(path)).toBe("one");
  renameSync(`${path}.tmp`, path);
  await untilRead("two");
});

test("a watch notices deletion", async () => {
  writeFileSync(path, "one");
  expect(readKeptFile(path)).toBe("one");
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

test("the five-second check catches missed edits, replacements, deletions and creations", async () => {
  // The watch on the link's directory cannot see writes in the target's directory.
  const elsewhere = mkdtempSync(join(tmpdir(), "exo-kept-target-"));
  let now = Date.now();
  async function check(previous: string | null, next: string | null) {
    expect(readKeptFile(path)).toBe(previous);
    now += 5_001;
    setSystemTime(new Date(now));
    expect(readKeptFile(path)).toBe(previous); // schedules the asynchronous stat
    await untilRead(next);
  }

  try {
    setSystemTime(new Date(now));
    const target = join(elsewhere, "target");
    writeFileSync(target, "one");
    symlinkSync(target, path);
    expect(readKeptFile(path)).toBe("one");

    writeFileSync(target, "two");
    utimesSync(target, 1, 1);
    await check("one", "two");

    writeFileSync(`${target}.tmp`, "new");
    utimesSync(`${target}.tmp`, 1, 1); // same size and mtime, different inode
    renameSync(`${target}.tmp`, target);
    await check("two", "new");

    rmSync(target);
    await check("new", null);
    writeFileSync(target, "back");
    await check(null, "back");
  } finally {
    setSystemTime();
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
