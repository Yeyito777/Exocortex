import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Command-routing tests mock the orchestrator process-wide. Exercise the real
// server, handler and orchestrator in an isolated child.
test("app clients catch up with a running turn exactly once", () => runSqliteCases(join(import.meta.dir, "turn-catchup.cases.ts"), 5), 60_000);
