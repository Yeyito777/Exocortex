import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttachedDrawingEvent } from "@exocortex/shared/protocol";
import { attachmentsDir, imageIdForBytes, storedDrawingPath } from "./attachments";
import { createDrawingFiles } from "./drawing-files";

let dir: string;
let sent: AttachedDrawingEvent[];
let files: ReturnType<typeof createDrawingFiles<object>>;
const client = {};
const copy = Buffer.from("as attached");
const id = imageIdForBytes(copy);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "drawing-files-"));
  mkdirSync(attachmentsDir(), { recursive: true });
  writeFileSync(storedDrawingPath(id), copy);
  sent = [];
  files = createDrawingFiles<object>({ send: (_client, event) => sent.push(event), timing: { pollMs: 20, goneMs: 60 } });
});
afterEach(() => {
  files.stop();
  rmSync(dir, { recursive: true, force: true });
  rmSync(storedDrawingPath(id), { force: true });
});

async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 5_000; !done() && Date.now() < end;) await Bun.sleep(5);
  expect(done()).toBe(true);
}
const contents = () => sent.map(event => event.content);

test("a drawing comes at once and again when its file changes, also by renaming another over it", async () => {
  const path = join(dir, "a.ansi");
  writeFileSync(path, "one");
  files.watch(client, [{ key: "a", id, path }]);
  await until(() => sent.length === 1);
  files.shown(client, ["a"]);
  writeFileSync(path, "two");
  await until(() => contents().at(-1) === "two");
  files.shown(client, ["a"]);
  writeFileSync(`${path}.tmp`, "three");
  renameSync(`${path}.tmp`, path);
  await until(() => contents().at(-1) === "three");
});

test("a client that shows nothing gets two, then the newest once it does", async () => {
  const path = join(dir, "a.ansi");
  writeFileSync(path, "0");
  files.watch(client, [{ key: "a", id, path }]);
  await until(() => sent.length === 1);
  for (let i = 1; i <= 5; i++) {
    writeFileSync(path, String(i));
    await Bun.sleep(30);
  }
  expect(sent.length).toBe(2);
  files.shown(client, ["a", "a"]);
  await until(() => contents().at(-1) === "5");
  expect(sent.length).toBe(3);
});

test("without the file the stored copy is shown, and nothing when that is gone too", async () => {
  const path = join(dir, "a.ansi");
  writeFileSync(path, "now");
  files.watch(client, [{ key: "a", id, path }, { key: "old", id }, { key: "none", id: "0".repeat(64) }]);
  await until(() => sent.length === 3);
  expect(Object.fromEntries(sent.map(event => [event.key, event.content]))).toEqual({ a: "now", old: "as attached", none: null });
  rmSync(path);
  files.shown(client, ["a"]);
  await until(() => contents().at(-1) === "as attached");
});

test("what the client has isn't sent again, and a file nobody names is let go", async () => {
  const path = join(dir, "a.ansi");
  writeFileSync(path, "one");
  files.watch(client, [{ key: "a", id, path }]);
  await until(() => sent.length === 1);
  files.watch(client, []);
  expect(files.files()).toEqual([]);
  files.watch(client, [{ key: "a", id, path, have: sent[0].hash }]);
  await Bun.sleep(60);
  expect(sent.length).toBe(1);
  files.forget(client);
  expect(files.files()).toEqual([]);
});

test("only .ansi files are read", async () => {
  const path = join(dir, "secret.txt");
  writeFileSync(path, "secret");
  files.watch(client, [{ key: "a", id, path }]);
  await until(() => sent.length === 1);
  expect(contents()).toEqual(["as attached"]);
  expect(files.files()).toEqual([]);
});
