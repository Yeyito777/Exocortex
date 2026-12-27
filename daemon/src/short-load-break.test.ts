import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

const cases = (file: string, passes: number, only = "", smallWindows = false) => () =>
  runSqliteCases(join(import.meta.dir, file), passes, { args: ["--timeout=100000", "-t", only], timeout: 170_000, stores: ["writer"], smallWindows });

// The real provider must replay all 320 prompts, in order, at production sizes.
const lostSession = "a Claude session that is gone";
test.concurrent("a lost Claude session replays all prompts", cases("short-load-break.cases.ts", 1, lostSession), 175_000);
test.concurrent("a chat in memory from a recent prompt on survives what may happen meanwhile",
  cases("short-load-break.cases.ts", 16, `^(?!.*${lostSession})`, true), 175_000);
test.concurrent("random steps leave it as they leave one loaded whole", cases("short-load-fuzz.cases.ts", 2, "", true), 175_000);
