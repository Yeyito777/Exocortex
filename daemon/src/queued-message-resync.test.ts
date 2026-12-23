import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Command-routing tests mock the orchestrator process-wide. Exercise the real
// orchestrator, handler and TUI event handling in an isolated child.
test("a prompt accepted while its sender is away shows once on re-open", () => runSqliteCases(join(import.meta.dir, "queued-message-resync.cases.ts"), 6), 60_000);
