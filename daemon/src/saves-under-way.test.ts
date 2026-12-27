import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Only the writer leaves a save under way. Command-routing tests mock the
// orchestrator process-wide: these exercise the real one in an isolated child.
test("prompts whose save is slow, refused or overtaken", () =>
  runSqliteCases(join(import.meta.dir, "saves-under-way.cases.ts"), 115, { stores: ["writer"], args: ["--timeout", "20000"] }), 60_000);
