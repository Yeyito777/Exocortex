import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

test("a chat's pages are read in a worker, and here when that fails", () => runSqliteCases(join(import.meta.dir, "page-reads.cases.ts"), 7, { args: ["--timeout=12000"], timeout: 28_000, stores: ["writer"] }), 30_000);
