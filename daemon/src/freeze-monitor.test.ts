import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { describeFreeze, job, jobs, startFreezeMonitor, stopFreezeMonitor } from "./freeze-monitor";

const spin = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* busy */ } };
type Report = { lagMs: number; freezes: Array<Record<string, any>>; jobs: Record<string, number> };

test.skipIf(!existsSync("/proc/thread-self/schedstat"))("importing the monitor in a worker opens no per-thread descriptor", async () => {
  const source = `
    import { readdirSync, readlinkSync } from "node:fs";
    const { job } = await import(${JSON.stringify(new URL("./freeze-monitor.ts", import.meta.url).href)});
    const target = "/proc/" + readlinkSync("/proc/thread-self") + "/schedstat";
    const opened = readdirSync("/proc/self/fd").some(fd => {
      try { return readlinkSync("/proc/self/fd/" + fd) === target; } catch { return false; }
    });
    postMessage(job("reader", () => opened));
  `;
  const url = URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
  const worker = new Worker(url, { type: "module" });
  try {
    const opened = await new Promise<boolean>((resolve, reject) => {
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message));
    });
    expect(opened).toBeFalse();
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
});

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

test("a named job that explains little of a freeze does not hide the rest", () => {
  describeFreeze(0);
  job("append to chat", () => {});
  spin(200);
  job("build model context", () => spin(60));
  const report = describeFreeze(260) as Report;
  expect(report.freezes.map(freeze => freeze.job)).toEqual(["build model context", "between append to chat and build model context"]);
  expect(report.freezes[1]!.ms).toBeGreaterThanOrEqual(199);
  // Explained by its job: the time before it was only idle.
  job("append to chat", () => {});
  Bun.sleepSync(60);
  job("save chat", () => spin(150));
  expect((describeFreeze(150) as Report).freezes.map(freeze => freeze.job)).toEqual(["save chat"]);
});

test("short work is no freeze, and errors and results pass through", () => {
  describeFreeze(0);
  expect(() => job("fails", () => { throw new Error("no"); })).toThrow("no");
  const wrapped = jobs("turn", { value: 3, add: (a: number, b: number) => a + b });
  expect([wrapped.value, wrapped.add(1, 2)]).toEqual([3, 3]);
  expect(describeFreeze(0)).toBeNull();
});

test("the running monitor sees a freeze nothing is named in, wherever it falls", async () => {
  const reports: Report[] = [];
  startFreezeMonitor(report => reports.push(report as Report));
  try {
    for (const idle of [70, 130]) {
      await Bun.sleep(idle);
      job("append to chat", () => {});
      reports.length = 0;
      Bun.sleepSync(250);
      await Bun.sleep(60);
      expect(reports.some(({ lagMs, freezes }) => lagMs >= 190 && freezes[0]!.job === "after append to chat" && freezes[0]!.ms >= 245)).toBe(true);
    }
  } finally { stopFreezeMonitor(); }
});
