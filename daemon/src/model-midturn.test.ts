import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Command-routing tests mock the orchestrator process-wide. Exercise the real
// orchestrator, handler and TUI event handling in an isolated child.
test("model switches queued mid-turn wait for the turn, on both stores", () => runSqliteCases(join(import.meta.dir, "model-midturn.cases.ts"), 8, { stores: ["inline", "writer", "json"] }), 60_000);
