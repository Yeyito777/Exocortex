import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptDraftStore } from "./promptdrafts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prompt-drafts-"));
  dirs.push(dir);
  return join(dir, "prompt-drafts");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const dead = () => false;

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe("prompt drafts", () => {
  test("a restarted TUI gets the unsent prompt back, multi-line and cursor included", () => {
    const dir = tempDir();
    const first = new PromptDraftStore(dir, { pid: 100, isAlive: dead });
    first.observe("line one\n  line two\n", 4);
    first.flushSync();

    const second = new PromptDraftStore(dir, { pid: 200, isAlive: dead });
    expect(second.claim()).toEqual({ text: "line one\n  line two\n", cursor: 4 });
    // It is now the new TUI's file: a crash before the next edit still keeps it.
    expect(readdirSync(dir)).toEqual(["200.json"]);
    const third = new PromptDraftStore(dir, { pid: 300, isAlive: dead });
    expect(third.claim()?.text).toBe("line one\n  line two\n");
  });

  test("changes are written after the debounce, not on every keystroke", async () => {
    const dir = tempDir();
    const store = new PromptDraftStore(dir, { pid: 100, isAlive: dead, writeDelayMs: 20 });
    store.observe("h", 1);
    store.observe("he", 2);
    expect(existsSync(join(dir, "100.json"))).toBe(false);
    await until(() => existsSync(join(dir, "100.json")));
    store.observe("hello", 5);
    store.dispose();
    expect(new PromptDraftStore(dir, { pid: 200, isAlive: dead }).claim()?.text).toBe("he");
  });

  test("sending or emptying the prompt removes the saved copy at once", async () => {
    const dir = tempDir();
    const store = new PromptDraftStore(dir, { pid: 100, isAlive: dead, writeDelayMs: 60_000 });
    store.observe("draft", 5);
    store.flushSync();
    expect(existsSync(join(dir, "100.json"))).toBe(true);
    store.observe("", 0);
    await until(() => !existsSync(join(dir, "100.json")));
    store.dispose();
    expect(new PromptDraftStore(dir, { pid: 200, isAlive: dead }).claim()).toBeNull();
  });

  test("an exec restores its own draft without overwriting it with a newer orphan", () => {
    const dir = tempDir();
    const first = new PromptDraftStore(dir, { pid: 100, isAlive: dead });
    first.observe("still working", 5);
    first.flushSync();
    const older = new Date(Date.now() - 60_000);
    utimesSync(join(dir, "100.json"), older, older);

    const other = new PromptDraftStore(dir, { pid: 200, isAlive: dead });
    other.observe("other window", 2);
    other.flushSync();

    const isAlive = (pid: number) => pid === 100;
    expect(new PromptDraftStore(dir, { pid: 100, isAlive }).claim()).toEqual({ text: "still working", cursor: 5 });
    expect(new PromptDraftStore(dir, { pid: 300, isAlive }).claim()).toEqual({ text: "other window", cursor: 2 });
  });

  test("a running TUI's draft is never taken; the newest orphan is", () => {
    const dir = tempDir();
    const alive = new PromptDraftStore(dir, { pid: 1, isAlive: dead });
    alive.observe("still typing here", 3);
    alive.flushSync();
    const old = new PromptDraftStore(dir, { pid: 2, isAlive: dead });
    old.observe("older orphan", 0);
    old.flushSync();
    utimesSync(join(dir, "2.json"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const newer = new PromptDraftStore(dir, { pid: 3, isAlive: dead });
    newer.observe("newer orphan", 0);
    newer.flushSync();

    // The claimers stay running.
    const isAlive = (pid: number) => pid === 1 || pid >= 10;
    expect(new PromptDraftStore(dir, { pid: 10, isAlive }).claim()?.text).toBe("newer orphan");
    expect(new PromptDraftStore(dir, { pid: 11, isAlive }).claim()?.text).toBe("older orphan");
    expect(new PromptDraftStore(dir, { pid: 12, isAlive }).claim()).toBeNull();
    expect(readdirSync(dir).sort()).toEqual(["1.json", "10.json", "11.json"]);
  });

  test("damaged files, crash temp files and month-old drafts are dropped", () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "5.json"), "{not json");
    writeFileSync(join(dir, ".6.json.tmp"), "partial");
    writeFileSync(join(dir, ".6.6.json.tmp.abc.discard"), "retired");
    mkdirSync(join(dir, ".7.7.json.tmp.123.discard"));
    writeFileSync(join(dir, "7.json"), JSON.stringify({ format: 1, text: "ancient", cursor: 0 }));
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, "7.json"), longAgo, longAgo);
    expect(new PromptDraftStore(dir, { pid: 9, isAlive: dead }).claim()).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  test.each(["damaged", "expired"])("a refused cleanup of %s drafts cannot prevent startup or overwrite it", kind => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const dir = tempDir();
    mkdirSync(dir);
    const path = join(dir, "100.json");
    const original = kind === "damaged" ? "{partial" : JSON.stringify({ format: 1, text: "old", cursor: 3 });
    writeFileSync(path, original);
    if (kind === "expired") utimesSync(path, 1, 1);
    const store = new PromptDraftStore(dir, { pid: 100, isAlive: dead });
    chmodSync(dir, 0o500);
    try {
      expect(store.claim()).toBeNull();
    } finally {
      chmodSync(dir, 0o700);
    }
    store.observe("fresh", 4);
    store.flushSync();
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(new PromptDraftStore(dir, { pid: 101, isAlive: dead }).claim()?.text).toBe("fresh");
  });

  test("a temporarily unreadable draft waits for another start, even across an exec", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    for (const owner of [100, 200]) {
      const dir = tempDir();
      mkdirSync(dir);
      const path = join(dir, `${owner}.json`);
      writeFileSync(path, JSON.stringify({ format: 1, text: "prior draft", cursor: 2 }));
      const before = new Date(Date.now() - 1000);
      utimesSync(path, before, before);
      chmodSync(path, 0);
      const restart = new PromptDraftStore(dir, { pid: 100, isAlive: dead });
      expect(restart.claim()).toBeNull();
      restart.observe("new draft", 3);
      restart.flushSync();
      expect(existsSync(path)).toBe(true);
      chmodSync(path, 0o600);
      const alive = (pid: number) => pid === 100;
      expect(new PromptDraftStore(dir, { pid: 300, isAlive: alive }).claim()?.text).toBe(owner === 100 ? undefined : "prior draft");
      const again = new PromptDraftStore(dir, { pid: 100, isAlive: alive });
      expect(again.claim()?.text).toBe("new draft");
      again.observe("", 0);
      again.flushSync();
      if (owner === 100) expect(new PromptDraftStore(dir, { pid: 400, isAlive: dead }).claim()?.text).toBe("prior draft");
    }
  });

  test("a newer draft format is left for a compatible TUI when an older draft is claimed", () => {
    const dir = tempDir();
    mkdirSync(dir);
    const future = join(dir, "100.json");
    const raw = JSON.stringify({ format: 2, text: "newer format", cursor: 5 });
    writeFileSync(future, raw);
    writeFileSync(join(dir, "200.json"), JSON.stringify({ format: 1, text: "supported" }));
    const restart = new PromptDraftStore(dir, { pid: 100, isAlive: dead });
    expect(restart.claim()?.text).toBe("supported");
    expect(readFileSync(future, "utf8")).toBe(raw);
    expect(new PromptDraftStore(dir, { pid: 300, isAlive: dead }).claim()?.text).toBe("supported");
    expect(readFileSync(future, "utf8")).toBe(raw);
  });

  test("a missing directory is just no draft", () => {
    expect(new PromptDraftStore(tempDir(), { pid: 9, isAlive: dead }).claim()).toBeNull();
  });
});
