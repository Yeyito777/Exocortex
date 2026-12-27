import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { checkInputs, coordinateChecks } from "../../scripts/dev/check-coordination";

let cache: string;
beforeEach(() => { cache = mkdtempSync(join(tmpdir(), "check-lock-")); });
afterEach(() => { rmSync(cache, { recursive: true, force: true }); });

const start = (snapshot = () => "tree") => coordinateChecks(cache, snapshot, 2_000);

async function leader(snapshot?: () => string) {
  const run = await start(snapshot);
  if (!run || run.joined) throw new Error("expected an independent run");
  return run;
}

test("only overlapping requests can share a success", async () => {
  const first = await leader();
  const waiting = start();
  first.finish(true, "Kitsune");
  expect(await waiting).toEqual({ joined: true, location: "Kitsune" });
  (await leader()).finish(true);
});

test("changes during a run, a different environment and a failed run all require fresh checks", async () => {
  let input = "tree";
  const first = await leader(() => input);
  input = "edited";
  const afterEdit = leader(() => input);
  first.finish(true);
  const second = await afterEdit;
  const different = leader();
  second.finish(true);
  const third = await different;
  const retry = leader();
  third.finish(false);
  (await retry).finish(true);
});

test("an interrupted writer cannot pass off an earlier run as its own", async () => {
  (await leader()).finish(true);
  const db = new Database(join(cache, "changed.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  const waiting = leader();
  db.close();
  (await waiting).finish(true);
});

test("fresh systemd scopes and identical snapshot rewrites share inputs, source and snapshot edits do not", () => {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: cache, stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  };
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "--no-gpg-sign", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const snap = join(cache, "test.ts.snap");
  writeFileSync(snap, "before");
  const before = checkInputs(cache);
  const invocation = process.env.INVOCATION_ID;
  try {
    process.env.INVOCATION_ID = "another-check";
    writeFileSync(snap, "before");
    expect(checkInputs(cache)).toBe(before);
    writeFileSync(snap, "after!");
    expect(checkInputs(cache)).not.toBe(before);
    writeFileSync(snap, "before");
    writeFileSync(join(cache, "new.ts"), "export {}");
    expect(checkInputs(cache)).not.toBe(before);
  } finally {
    if (invocation === undefined) delete process.env.INVOCATION_ID;
    else process.env.INVOCATION_ID = invocation;
  }
});
