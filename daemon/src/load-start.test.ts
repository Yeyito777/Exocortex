import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

const cases = (file: string, passes: number) => () => runSqliteCases(join(import.meta.dir, file), passes, { args: ["--timeout=60000"], timeout: 110_000, stores: ["writer"] });

test.concurrent("a long Claude chat loads from a recent prompt on", cases("load-start.cases.ts", 14), 115_000);
test.concurrent("turns of a chat loaded so are those of the whole chat", cases("short-load-turns.cases.ts", 11), 115_000);
