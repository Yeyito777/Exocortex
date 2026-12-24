import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

const cases = (file: string, passes: number, only = "") => () => runSqliteCases(join(import.meta.dir, file), passes, { args: ["--timeout=60000", "-t", only], timeout: 110_000, stores: ["writer"] });

test.concurrent("a long Claude chat loads from a recent prompt on", cases("load-start.cases.ts", 14), 115_000);
// Two processes side by side: together they take long on a busy machine.
test.concurrent("turns of a chat loaded so are those of the whole chat", cases("short-load-turns.cases.ts", 8, "^(?!.*session)"), 115_000);
test.concurrent("its session is resumed, or replaced from the whole chat", cases("short-load-turns.cases.ts", 8, "session"), 115_000);
