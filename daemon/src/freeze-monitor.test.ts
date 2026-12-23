import { expect, test } from "bun:test";
import { describeFreeze, job, jobs } from "./freeze-monitor";

const spin = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* busy */ } };
type Report = { lagMs: number; freezes: Array<Record<string, any>>; jobs: Record<string, number> };

test("a freeze names its job, the job's parts and what the time went to", () => {
  describeFreeze(0);
  job("command rename", () => { job("save chat", () => Bun.sleepSync(260)); spin(20); });
  const report = describeFreeze(0) as Report;
  expect(report.lagMs).toBeGreaterThanOrEqual(260);
  const [freeze] = report.freezes;
  expect(freeze!.job).toBe("command rename");
  expect(freeze!.parts["save chat"]).toBeGreaterThanOrEqual(259);
  // Asleep, not running: the shape of a write waiting for the disk.
  expect(freeze!.blocked).toBeGreaterThan(freeze!.running);
  expect(report.jobs["command rename"]).toBeGreaterThanOrEqual(279);
  // Reported once.
  expect(describeFreeze(0)).toBeNull();
});

test("a freeze outside any job says what ran before it", () => {
  describeFreeze(0);
  job("append to chat", () => {});
  spin(120);
  const report = describeFreeze(300) as Report;
  expect(report.freezes[0]!.job).toBe("after append to chat");
  expect(report.freezes[0]!.ms).toBeGreaterThanOrEqual(119);
});

test("short work is no freeze, and errors and results pass through", () => {
  describeFreeze(0);
  expect(() => job("fails", () => { throw new Error("no"); })).toThrow("no");
  const wrapped = jobs("turn", { value: 3, add: (a: number, b: number) => a + b });
  expect([wrapped.value, wrapped.add(1, 2)]).toEqual([3, 3]);
  expect(describeFreeze(0)).toBeNull();
});
