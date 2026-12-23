import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

describe("DB-first orchestrator persistence", () => {
  test("passes isolated persistence and daemon-owned turn-chain cases", () => {
    // handler.test.ts deliberately replaces the orchestrator module for command
    // routing coverage. Run the real-orchestrator cases in a child Bun process so
    // that process-wide module mock cannot turn these persistence checks into
    // false positives when the complete daemon suite runs in one worker.
    const child = Bun.spawnSync([
      process.execPath,
      "test",
      join(import.meta.dir, "orchestrator-persistence.cases.ts"),
    ], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
      // Kill a hung child in time to report its output.
      timeout: 28_000,
    });
    const output = `${child.stdout.toString()}${child.stderr.toString()}`;
    expect(child.exitCode, output).toBe(0);
    expect(output).toContain("114 pass");
    expect(output).toContain("0 fail");
    // 114 cases in one child, each with its own 5 s limit: the default 5 s for
    // all of them ran out under a loaded check.
  }, 30_000);

  test("passes them with the daemon's store", () =>
    runSqliteCases(join(import.meta.dir, "orchestrator-persistence.cases.ts"), 114, { stores: ["writer"], timeout: 40_000 }), 45_000);
});
