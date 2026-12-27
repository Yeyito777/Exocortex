import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

test("old prompts are looked up in a worker", () => runSqliteCases(join(import.meta.dir, "cold-reads.cases.ts"), 103), 60_000);
