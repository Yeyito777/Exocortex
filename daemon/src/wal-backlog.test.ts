import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

test("folder changes while the SQLite writer is backlogged", () =>
  runSqliteCases(join(import.meta.dir, "wal-backlog.cases.ts"), 5, { stores: ["writer"] }), 60_000);
