import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { configuredCaseStore, runSqliteCases } from "./sqlite-cases-test-helper";
import { interruptedRunWorkTimer, sleptLong } from "./work-timer";
import { CONTEXT_COMPACTION_FINISHED_KIND, createMessageMetadata, type StoredMessage } from "./messages";

const ai = (startedAt: number, endedAt: number | null, workTimerStartedAt: number | null = startedAt): StoredMessage => ({
  role: "assistant", content: "answer",
  metadata: { ...createMessageMetadata(startedAt, "gpt-5.5", { endedAt }), ...(workTimerStartedAt === null ? {} : { workTimerStartedAt }) },
});
const user = (): StoredMessage => ({
  role: "user", content: "request", metadata: createMessageMetadata(0, "gpt-5.5"),
});

describe("work timer", () => {
  // The eight cases have individual timeouts. Give the wrapper time to
  // start the isolated orchestrator as well as to collect their results.
  test("passes isolated daemon lifecycle checks", () =>
    runSqliteCases(join(import.meta.dir, "work-timer-integration.cases.ts"), 8, {
      stores: [configuredCaseStore()],
    }), 60_000);

  test("a replay after a restart continues the interrupted run without charging the downtime", () => {
    // 110 s of work in the run before the daemon went down at 134 s.
    expect(interruptedRunWorkTimer([user(), ai(100_000, 134_000, 24_000)], 200_000)).toBe(90_000);
    // Tool results and notices between the work and the replay change nothing.
    expect(interruptedRunWorkTimer([
      user(), ai(100_000, 134_000, 24_000),
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }], metadata: null },
      { role: "system", content: "notice", metadata: null },
    ], 200_000)).toBe(90_000);
    // A compaction that finished the interrupted work carries its timer too.
    expect(interruptedRunWorkTimer([user(), {
      role: "system", content: "Compaction finished",
      metadata: { ...createMessageMetadata(120_000, "gpt-5.5", { endedAt: 134_000 }), workTimerStartedAt: 24_000, kind: CONTEXT_COMPACTION_FINISHED_KIND },
    }], 200_000)).toBe(90_000);
  });

  test("a suspended Chrono wait's gap is work: the resumed run counts it", () => {
    expect(interruptedRunWorkTimer([user(), ai(100_000, 134_000, 24_000)], 200_000, true)).toBe(24_000);
    // No work before the wait: a fresh timer, as without the gap.
    expect(interruptedRunWorkTimer([user()], 200_000, true)).toBe(200_000);
  });

  test("only a sleep that really lasted past five minutes counts as long", () => {
    expect(sleptLong(0, 17_000)).toBe(false);
    expect(sleptLong(0, 5 * 60_000)).toBe(false);
    expect(sleptLong(0, 5 * 60_000 + 1)).toBe(true);
  });

  test("a replay starts a fresh timer when the interrupted turn left no work to continue", () => {
    expect(interruptedRunWorkTimer([], 200_000)).toBe(200_000);
    // Died before its first output: never continue the previous run instead.
    expect(interruptedRunWorkTimer([ai(0, 134_000), user()], 200_000)).toBe(200_000);
    // History from before work timers, or work that never ended.
    expect(interruptedRunWorkTimer([user(), ai(100_000, 134_000, null)], 200_000)).toBe(200_000);
    expect(interruptedRunWorkTimer([user(), ai(100_000, null)], 200_000)).toBe(200_000);
  });
});
