import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

test("pasted images are found in the stored chat", () => runSqliteCases(join(import.meta.dir, "image-requests.cases.ts"), 4), 55_000);
