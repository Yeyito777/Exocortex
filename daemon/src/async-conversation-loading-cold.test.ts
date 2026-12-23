import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Command-routing tests mock the orchestrator process-wide. Exercise the real
// domain/worker path in an isolated child.
// A case may take most of this test's limit under load (the first one starts
// the loader workers).
test("cold conversations through undo, deletion, subagents, Chrono sleeps and commands", () => runSqliteCases(join(import.meta.dir, "async-conversation-loading-cold.cases.ts"), 17, { args: ["--timeout=12000"], timeout: 28_000 }), 30_000);
