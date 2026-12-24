import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFileSoon, diskSettled, flushDiskSync, removeFileSoon, writeFileSoon, writeFileStored, writeStateAfter } from "./disk-queue";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "exo-disk-queue-")); });
afterEach(async () => { await diskSettled(); rmSync(dir, { recursive: true, force: true }); });
const text = (path: string) => readFileSync(path, "utf8");

test("a burst of changes is written once, whole, with the last state", async () => {
  const path = join(dir, "made/for/it/state.json");
  let written = 0, value = 0;
  for (; value < 50; value++) writeFileSoon(path, () => { written++; return String(value); }, { mode: 0o600 });
  await diskSettled(path);
  expect([written, text(path), statSync(path).mode & 0o777]).toEqual([1, "50", 0o600]);
  expect(readdirSync(join(dir, "made/for/it"))).toEqual(["state.json"]);
});

test("a change during a write is written after it, and removal keeps its place", async () => {
  const path = join(dir, "state.json");
  const order: string[] = [];
  writeFileSoon(path, () => {
    order.push("first");
    writeFileSoon(path, () => { order.push("second"); return "second"; });
    return "first";
  });
  await diskSettled(path);
  expect([order, text(path)]).toEqual([["first", "second"], "second"]);
  removeFileSoon(path);
  await diskSettled(path);
  expect(existsSync(path)).toBe(false);
  removeFileSoon(path);
  writeFileSoon(path, () => "back");
  await diskSettled();
  expect(text(path)).toBe("back");
});

test("who waits for its content hears when that, or newer, is in the file, or that it could not be written", async () => {
  const path = join(dir, "state.json");
  const heard: string[] = [];
  const first = writeFileStored(path, () => "1").then(() => heard.push(`first ${text(path)}`));
  const second = writeFileStored(path, () => "2").then(() => heard.push(`second ${text(path)}`));
  await Promise.all([first, second]);
  expect(heard).toEqual(["first 2", "second 2"]);
  // Written at once by a caller that cannot wait.
  const flushed = writeFileStored(path, () => "3");
  flushDiskSync(path);
  await flushed;
  expect(text(path)).toBe("3");
  writeFileSoon(join(dir, "file"), () => "");
  await diskSettled();
  await expect(writeFileStored(join(dir, "file/state.json"), () => "4")).rejects.toThrow();
  removeFileSoon(join(dir, "file/state.json"));
  await diskSettled();
});

test("appends keep their order across writes, and may rotate the file between them", async () => {
  const path = join(dir, "a.log");
  const seen: number[] = [];
  let lines = "";
  for (let i = 0; i < 200; i++) {
    lines += `${i}\n`;
    appendFileSoon(path, `${i}\n`, { beforeAppend: async bytes => {
      seen.push(bytes);
      if (seen.length === 2) await rename(path, `${path}.1`);
    } });
    if (i % 20 === 0) await Bun.sleep(0);
  }
  await diskSettled(path);
  expect(seen.length).toBeGreaterThan(1);
  expect(text(`${path}.1`) + text(path)).toBe(lines);
});

test("a failed write is reported, keeps the old file and clears with the next good one", async () => {
  const path = join(dir, "ro/state.json");
  mkdirSync(join(dir, "ro"));
  writeFileSoon(path, () => "old");
  await diskSettled(path);
  const errors: unknown[] = [];
  chmodSync(join(dir, "ro"), 0o500);
  writeFileSoon(path, () => "new", { onError: error => errors.push(error) });
  await expect(diskSettled(path)).rejects.toThrow("EACCES");
  expect([errors.length, text(path)]).toEqual([1, "old"]);
  chmodSync(join(dir, "ro"), 0o700);
  writeFileSoon(path, () => "new");
  await diskSettled(path);
  expect(text(path)).toBe("new");
});

test("an exiting process writes what had not started", async () => {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { appendFileSoon, writeFileSoon } = await import(${JSON.stringify(join(import.meta.dir, "disk-queue.ts"))});
    writeFileSoon(${JSON.stringify(join(dir, "state.json"))}, () => "last");
    appendFileSoon(${JSON.stringify(join(dir, "a.log"))}, "bye\\n");
    process.exit(3);
  `]);
  expect(child.exitCode).toBe(3);
  expect([text(join(dir, "state.json")), text(join(dir, "a.log"))]).toEqual(["last", "bye\n"]);
  writeFileSoon(join(dir, "state.json"), () => "newer");
  flushDiskSync();
  expect(text(join(dir, "state.json"))).toBe("newer");
});

test("a flush in the middle of a write wins over it", async () => {
  const path = join(dir, "state.json");
  for (let i = 0; i < 60; i++) {
    writeFileSoon(path, () => `old ${i}`);
    // Land at every stage of the write: before it, in it, at its rename.
    for (let step = 0; step < i % 12; step++) await (step % 3 === 2 ? Bun.sleep(0) : Promise.resolve());
    writeFileSoon(path, () => `new ${i}`);
    flushDiskSync(path);
    expect(text(path)).toBe(`new ${i}`);
    await diskSettled(path);
    expect(text(path)).toBe(`new ${i}`);
  }
  expect(readdirSync(dir)).toEqual(["state.json"]);
});

test("a state file waits for the database writes made before it, and holds what was so then", async () => {
  const path = join(dir, "state.json"), gone = join(dir, "gone.json"), log = join(dir, "a.log");
  writeFileSoon(gone, () => "there");
  await diskSettled();
  const order: string[] = [];
  let stored!: () => void;
  const database = new Promise<void>(resolve => { stored = () => { order.push("stored"); resolve(); }; });
  writeStateAfter({ settled: () => database, settle: () => { order.push("settled"); } });
  try {
    let value = "before";
    writeFileSoon(path, () => value);
    removeFileSoon(gone);
    appendFileSoon(log, "line\n");
    await diskSettled(log);
    value = "after";
    expect([existsSync(path), existsSync(gone)]).toEqual([false, true]);
    stored();
    await diskSettled();
    expect([text(path), existsSync(gone)]).toEqual(["before", false]);
    writeFileSoon(path, () => { order.push("content"); return "at exit"; });
    flushDiskSync();
    expect([text(path), order]).toEqual(["at exit", ["stored", "content", "settled"]]);
  } finally { writeStateAfter(null); }
});
