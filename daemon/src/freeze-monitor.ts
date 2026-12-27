/**
 * What the daemon's main thread was doing when it froze. Always on.
 *
 * Everything a client sees waits for this one thread. A timer that fires late
 * says how long it was away; this says why: running code, waiting for a CPU,
 * reading memory back from disk (major faults), or blocked in the kernel, and
 * which job() it was in. A job costs well under a microsecond, plus 1 µs for a
 * reading of the kernel's counters at most once per READING_INTERVAL_MS.
 */

import { openSync, readSync } from "node:fs";
import { log } from "./log";

/** A freeze outside any job shows only as a late tick, so one can go unseen up to this long past FREEZE_WARN_MS. Costs about 1 ms of CPU a second. */
const TICK_MS = 50;
export const FREEZE_WARN_MS = 100;
/** Shorter stretches are not worth keeping a breakdown of. */
const STRETCH_MIN_MS = 50;
const READING_INTERVAL_MS = 10;

interface Reading { at: number; runMs: number; waitMs: number }
/** One uninterrupted stretch on the main thread, with the job it was in. */
interface Stretch { job: string; ms: number; running: number; waitingForCpu: number; blocked: number; diskFaults: number; parts?: Record<string, number> }

/** Linux: "run_ns wait_ns slices" of the main thread. Elsewhere only CPU time is known. */
let schedstat: number | null = null;
// Short-lived readers import this module too. Bun's workers share the
// process descriptor table and leave an open fd behind on termination.
if (Bun.isMainThread) {
  try { schedstat = openSync("/proc/thread-self/schedstat", "r"); } catch { /* not Linux */ }
}
const buffer = Buffer.allocUnsafe(128);

function read(at: number): Reading {
  if (schedstat !== null) {
    const [run, wait] = buffer.toString("latin1", 0, readSync(schedstat, buffer, 0, buffer.length, 0)).split(" ");
    return { at, runMs: Number(run) / 1e6, waitMs: Number(wait) / 1e6 };
  }
  const cpu = process.cpuUsage();
  return { at, runMs: (cpu.user + cpu.system) / 1e3, waitMs: 0 };
}

let last = read(performance.now());
/** Asking for these takes longer (it sums every thread), so only after a long stretch and at each tick. */
let faults = process.resourceUsage().majorPageFault;
let current: string | null = null;
let parts: Map<string, number> | null = null;
/** Since the last tick: time per job, and the stretches long enough to explain a freeze. */
const busy = new Map<string, number>();
let stretches: Stretch[] = [];
/** The latest long gap between jobs: idle, or a freeze in code that is not in a job. */
let gap: Stretch | null = null;
let lastJob = "none";

function since(from: Reading, to: Reading, job: string): Stretch {
  const ms = to.at - from.at;
  const running = to.runMs - from.runMs;
  const waitingForCpu = to.waitMs - from.waitMs;
  const diskFaults = -faults + (faults = process.resourceUsage().majorPageFault);
  return {
    job, ms: Math.round(ms), running: Math.round(running), waitingForCpu: Math.round(waitingForCpu),
    blocked: Math.max(0, Math.round(ms - running - waitingForCpu)), diskFaults,
  };
}

/** Unnamed time ends here: remember it when it was long, between which two names. */
function boundary(next: string, at: number): void {
  if (at - last.at < READING_INTERVAL_MS) return;
  const reading = read(at);
  if (at - last.at >= STRETCH_MIN_MS) gap = since(last, reading, `between ${lastJob} and ${next}`);
  last = reading;
}

/** Name a point in a long async function: a freeze outside any job() is reported between the two nearest names. */
export function mark(name: string): void {
  if (current !== null) return;
  boundary(name, performance.now());
  lastJob = name;
}

/** Name a piece of synchronous main-thread work. A job inside another one is listed as its part. */
export function job<T>(name: string, run: () => T): T {
  const startedAt = performance.now();
  if (current !== null) {
    try { return run(); } finally {
      const ms = performance.now() - startedAt;
      if (ms >= 1) (parts ??= new Map()).set(name, (parts.get(name) ?? 0) + ms);
    }
  }
  boundary(name, startedAt);
  current = name;
  parts = null;
  try { return run(); } finally {
    current = null;
    lastJob = name;
    const endedAt = performance.now();
    const ms = endedAt - startedAt;
    busy.set(name, (busy.get(name) ?? 0) + ms);
    if (ms >= STRETCH_MIN_MS) {
      const reading = read(endedAt);
      const stretch = since(last, reading, name);
      if (parts !== null) stretch.parts = rounded(parts);
      stretches.push(stretch);
      last = reading;
    }
  }
}

/** The same object with each of its functions running as its own job. */
export function jobs<T extends object>(prefix: string, functions: T): T {
  return Object.fromEntries(Object.entries(functions).map(([key, value]) => {
    if (typeof value !== "function") return [key, value];
    const name = `${prefix} ${key}`;
    return [key, (...args: unknown[]) => job(name, () => (value as (...args: unknown[]) => unknown)(...args))];
  })) as T;
}

/** `target` with each of its class's methods running as a job. */
export function jobMethods<T extends object>(prefix: string, target: T): T {
  const wrapped = Object.create(target) as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(target))) {
    const method = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(target), key)?.value as unknown;
    if (key === "constructor" || typeof method !== "function") continue;
    const name = `${prefix} ${key}`;
    wrapped[key] = (...args: unknown[]) => job(name, () => (method as (...args: unknown[]) => unknown).apply(target, args));
  }
  return wrapped as T;
}

function rounded(times: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...times].filter(([, ms]) => ms >= 1).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, ms]) => [name, Math.round(ms)]));
}

/**
 * What to log at a tick that came lagMs late; null without a freeze. A freeze
 * that started and ended between two ticks shows only as a long job. Starts the
 * next window.
 */
export function describeFreeze(lagMs: number, now = performance.now()): Record<string, unknown> | null {
  const reading = read(now);
  if (lagMs < FREEZE_WARN_MS && stretches.length === 0) {
    faults = process.resourceUsage().majorPageFault;
    last = reading;
    busy.clear();
    gap = null;
    return null;
  }
  const tail = since(last, reading, `after ${lastJob}`);
  stretches.sort((a, b) => b.ms - a.ms);
  const longest = Math.max(lagMs, stretches[0]?.ms ?? 0);
  // Named work first. What it does not account for was in the last long stretch nothing was named in.
  const freezes = stretches.slice(0, 3);
  if (freezes.length === 0 || lagMs - freezes.reduce((sum, { ms }) => sum + ms, 0) >= FREEZE_WARN_MS) {
    freezes.push(tail.ms >= STRETCH_MIN_MS || !gap ? tail : gap);
  }
  const report = longest < FREEZE_WARN_MS ? null : {
    lagMs: Math.round(longest),
    freezes,
    jobs: rounded(busy),
    rssMb: Math.round(process.memoryUsage.rss() / 1024 / 1024),
  };
  last = reading;
  busy.clear();
  stretches = [];
  gap = null;
  return report;
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startFreezeMonitor(onFreeze = (report: Record<string, unknown>) => log("warn", `perf: event_loop_lag ${JSON.stringify(report)}`)): void {
  if (timer) return;
  let expectedAt = performance.now() + TICK_MS;
  timer = setInterval(() => {
    const now = performance.now();
    const report = describeFreeze(now - expectedAt, now);
    expectedAt = now + TICK_MS;
    if (report) onFreeze(report);
  }, TICK_MS);
  timer.unref();
}

export function stopFreezeMonitor(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
