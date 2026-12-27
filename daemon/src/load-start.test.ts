import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

const cases = (file: string, passes: number, only = "", smallWindows = false) => () =>
  runSqliteCases(join(import.meta.dir, file), passes, { args: ["--timeout=60000", "-t", only], timeout: 110_000, stores: ["writer"], smallWindows });

// Keep the boundary tests and the whole-vs-mixed turn sequence at production sizes.
const boundary = "a short load begins at|a load is short only";
test.concurrent("a long Claude chat loads from a recent prompt on", cases("load-start.cases.ts", 2, boundary), 115_000);
test.concurrent("load records, copies and recovery from changed rows",
  cases("load-start.cases.ts", 12, `^(?!.*(?:${boundary}))`, true), 115_000);
const comparison = "loads that begin at different prompts";
test.concurrent("turns of a chat loaded so are those of the whole chat", cases("short-load-turns.cases.ts", 1, comparison), 115_000);
test.concurrent("sessions, compaction, unwinds and replies across the load boundary",
  cases("short-load-turns.cases.ts", 20, `^(?!.*${comparison})`, true), 115_000);
