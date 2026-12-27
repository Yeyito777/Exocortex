import { expect, test } from "bun:test";
import { suiteCounts } from "../../scripts/dev/check-output";

test("a child suite's failure printed by an assertion does not replace the outer counts", () => {
  const output = `src/providers/gemini/quota-wait.test.ts:
error: bun test
 1 pass
 10 skip
 2 fail
 1 error
Ran 13 tests across 1 file.
(fail) real-orchestrator quota-wait cases

 2742 pass
 1 fail
 10169 expect() calls
Ran 2743 tests across 216 files. [22.93s]`;
  expect(suiteCounts(output)).toEqual({ pass: 2742, skip: 0, fail: 1, errors: 0 });
});

test("reports skips and unhandled errors from the outer suite", () => {
  expect(suiteCounts(" 0 pass\n 2 skip\n 0 fail\n 3 errors\nRan 2 tests across 1 file.")).toEqual({
    pass: 0, skip: 2, fail: 0, errors: 3,
  });
});
