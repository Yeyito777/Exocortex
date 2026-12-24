import { test } from "bun:test";
import { join } from "node:path";
import { runSqliteCases } from "./sqlite-cases-test-helper";

test("prompts of Claude chats record where a load may begin", () => runSqliteCases(join(import.meta.dir, "load-start.cases.ts"), 7, { args: ["--timeout=20000"], timeout: 60_000, stores: ["writer"] }), 65_000);
