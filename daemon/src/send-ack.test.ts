import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Command-routing tests mock the orchestrator process-wide. Exercise the real
// orchestrator, handler and TUI client in an isolated child.
test("a prompt sent across a daemon restart or a dropped link runs once", () => runSqliteCases(join(import.meta.dir, "send-ack.cases.ts"), 5), 60_000);
