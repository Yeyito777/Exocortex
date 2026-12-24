import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

const cases = (file: string, passes: number) => () => runSqliteCases(join(import.meta.dir, file), passes, { args: ["--timeout=100000"], timeout: 170_000, stores: ["writer"] });

test.concurrent("a chat in memory from a recent prompt on survives what may happen meanwhile", cases("short-load-break.cases.ts", 17), 175_000);
test.concurrent("random steps leave it as they leave one loaded whole", cases("short-load-fuzz.cases.ts", 2), 175_000);
