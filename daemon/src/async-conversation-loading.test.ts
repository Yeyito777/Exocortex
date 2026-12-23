import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// Command-routing tests mock the orchestrator process-wide. Exercise the real
// domain/worker path in an isolated child.
// A case may take most of this test's limit under load (the first one starts
// the loader workers).
test("real asynchronous admission, queues, compaction, rewrites and cancellation", () => runSqliteCases(join(import.meta.dir, "async-conversation-loading.cases.ts"), 14, { args: ["--timeout=12000"], timeout: 28_000 }), 30_000);
