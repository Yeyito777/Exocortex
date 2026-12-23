import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

// These cases need the SQLite backend, which is chosen once per process.
test("the daemon takes in what another process committed to its store", () => runSqliteCases(join(import.meta.dir, "store-reload.cases.ts"), 6), 60_000);
