import { test } from "bun:test";
import { join } from "node:path";
import { configuredCaseStore, runSqliteCases } from "./sqlite-cases-test-helper";

// Keep the real orchestrator isolated from module mocks. Load it once for all
// five scenarios, using the same store as a plain daemon test.
test("Claude Code context compaction", () =>
  runSqliteCases(join(import.meta.dir, "claude-code-compaction.cases.ts"), 5, {
    stores: [configuredCaseStore()],
  }), 60_000);
