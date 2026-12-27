import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Keep the real orchestrator isolated from module mocks. Load it once for all
// five scenarios, using the same store as a plain daemon test.
test("Claude Code context compaction", () =>
  runSqliteCases(join(import.meta.dir, "claude-code-compaction.cases.ts"), 5, {
    stores: [process.env.EXOCORTEX_CONVERSATION_STORE?.trim().toLowerCase() === "sqlite" ? "inline" : "json"],
  }), 60_000);
