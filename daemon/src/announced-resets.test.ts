import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { flushDiskSync } from "./disk-queue";
import { tmpdir } from "os";
import { join } from "path";
import { ANNOUNCED_RESET_GRACE_MS, createAnnouncedResetStore, validateAnnouncedReset, weeklyResetLanded, type AnnouncedResetStore } from "./announced-resets";
import type { ProviderId, UsageData } from "./messages";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = 1_797_000_000_000;

const stores: AnnouncedResetStore[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(path: string | null = null) {
  let now = T0;
  const changes: ProviderId[] = [];
  const store = createAnnouncedResetStore({ path, now: () => now, onChange: provider => changes.push(provider) });
  stores.push(store);
  return { store, changes, setNow: (t: number) => { now = t; } };
}

function weekly(utilization: number, resetsAt: number | null, capacity?: number): UsageData {
  return { fiveHour: null, sevenDay: { utilization, resetsAt }, ...(capacity ? { capacity } : {}) };
}

const flush = () => new Promise<void>(resolve => queueMicrotask(resolve));

const saved = (path: string) => { flushDiskSync(path); return JSON.parse(readFileSync(path, "utf8")); };

describe("validateAnnouncedReset", () => {
  test("accepts a time ahead with a link and note", () => {
    expect(validateAnnouncedReset({ landsBy: T0 + DAY, url: "https://x.com/a/status/1", note: "weekly" }, T0)).toBeNull();
  });

  test("refuses bad times, links and notes", () => {
    expect(validateAnnouncedReset({ landsBy: Number.NaN }, T0)).toContain("landsBy");
    expect(validateAnnouncedReset({ landsBy: T0 - ANNOUNCED_RESET_GRACE_MS }, T0)).toContain("passed");
    expect(validateAnnouncedReset({ landsBy: T0 + 31 * DAY }, T0)).toContain("30 days");
    expect(validateAnnouncedReset({ landsBy: T0 + HOUR, url: "javascript:alert(1)" }, T0)).toContain("url");
    expect(validateAnnouncedReset({ landsBy: T0 + HOUR, note: "x".repeat(201) }, T0)).toContain("note");
  });

  test("a time just past is still fine within the grace period", () => {
    expect(validateAnnouncedReset({ landsBy: T0 - HOUR }, T0)).toBeNull();
  });
});

describe("weeklyResetLanded", () => {
  const due = T0 + 3 * DAY;
  test("the window restarting early (its end a week out) is a reset", () => {
    expect(weeklyResetLanded({ pct: 80, capacity: 100, resetsAt: due }, { pct: 80, capacity: 100, resetsAt: T0 + 7 * DAY }, T0)).toBe(true);
  });

  test("a sharp drop before the window is due is a reset", () => {
    expect(weeklyResetLanded({ pct: 80, capacity: 100, resetsAt: due }, { pct: 2, capacity: 100, resetsAt: due }, T0)).toBe(true);
  });

  test("read jitter, small drops and a capacity change are not", () => {
    expect(weeklyResetLanded({ pct: 80, capacity: 100, resetsAt: due }, { pct: 80, capacity: 100, resetsAt: due + 5_000 }, T0)).toBe(false);
    expect(weeklyResetLanded({ pct: 80, capacity: 100, resetsAt: due }, { pct: 80, capacity: 100, resetsAt: due + 5 * HOUR }, T0)).toBe(false);
    expect(weeklyResetLanded({ pct: 80, capacity: 100, resetsAt: due }, { pct: 70, capacity: 100, resetsAt: due }, T0)).toBe(false);
    expect(weeklyResetLanded({ pct: 80, capacity: 200, resetsAt: due }, { pct: 40, capacity: 100, resetsAt: due }, T0)).toBe(false);
  });

  test("the window's own scheduled reset is not an announced one", () => {
    expect(weeklyResetLanded({ pct: 80, capacity: 100, resetsAt: T0 + 10 * 60_000 }, { pct: 0, capacity: 100, resetsAt: T0 + 7 * DAY }, T0)).toBe(false);
  });
});

describe("announced reset store", () => {
  test("decorates the provider's usage, and only that provider's", async () => {
    const { store, changes } = harness();
    store.set("openai", { landsBy: T0 + DAY, url: "https://x.com/a/status/1" });
    await flush();
    expect(changes).toEqual(["openai"]);
    const usage = weekly(80, T0 + 3 * DAY);
    expect(store.decorate("openai", usage)?.announcedReset).toEqual({ landsBy: T0 + DAY, setAt: T0, url: "https://x.com/a/status/1" });
    expect(store.decorate("anthropic", usage)).toBe(usage);
    expect(store.decorate("openai", null)).toBeNull();
  });

  test("passes a /proxy remote's announcement on, and drops a stale one", () => {
    const { store } = harness();
    const remote = { landsBy: T0 + DAY, setAt: T0 - HOUR };
    expect(store.decorate("anthropic", weekly(50, null), remote)?.announcedReset).toEqual(remote);
    const stale = { ...weekly(50, null), announcedReset: remote };
    expect(store.decorate("anthropic", stale)).not.toHaveProperty("announcedReset");
  });

  test("clears itself when the weekly window resets early", async () => {
    const { store, changes } = harness();
    store.set("openai", { landsBy: T0 + DAY });
    store.observe("openai", weekly(85, T0 + 3 * DAY));
    store.observe("openai", weekly(86, T0 + 3 * DAY + 2_000));
    expect(store.get("openai")).not.toBeNull();
    store.observe("openai", weekly(0, T0 + 7 * DAY));
    expect(store.get("openai")).toBeNull();
    await flush();
    expect(changes).toEqual(["openai", "openai"]);
  });

  test("clears itself on a sharp drop of combined usage", () => {
    const { store } = harness();
    store.set("anthropic", { landsBy: T0 + DAY });
    store.observe("anthropic", weekly(150, T0 + 2 * DAY, 200));
    expect(store.decorate("anthropic", weekly(20, T0 + 2 * DAY, 200))).not.toHaveProperty("announcedReset");
  });

  test("expires a few hours after its time", async () => {
    const { store, changes, setNow } = harness();
    store.set("openai", { landsBy: T0 + HOUR });
    setNow(T0 + HOUR + ANNOUNCED_RESET_GRACE_MS - 1);
    expect(store.get("openai")).not.toBeNull();
    setNow(T0 + HOUR + ANNOUNCED_RESET_GRACE_MS);
    expect(store.get("openai")).toBeNull();
    expect(store.list()).toEqual({});
    await flush();
    expect(changes).toEqual(["openai", "openai"]);
  });

  test("clear and list", () => {
    const { store } = harness();
    store.set("openai", { landsBy: T0 + DAY, note: "weekly" });
    store.set("anthropic", { landsBy: T0 + 2 * DAY });
    expect(Object.keys(store.list()).sort()).toEqual(["anthropic", "openai"]);
    expect(store.clear("openai")).toBe(true);
    expect(store.clear("openai")).toBe(false);
    expect(Object.keys(store.list())).toEqual(["anthropic"]);
  });

  test("survives a restart, with the last weekly reading", () => {
    const dir = mkdtempSync(join(tmpdir(), "announced-resets-"));
    dirs.push(dir);
    const path = join(dir, "announced-resets.json");
    const first = harness(path);
    first.store.set("openai", { landsBy: T0 + DAY, url: "https://x.com/a/status/1" });
    first.store.observe("openai", weekly(85, T0 + 3 * DAY));
    expect(saved(path).openai.landsBy).toBe(T0 + DAY);

    const second = harness(path);
    expect(second.store.get("openai")).toEqual({ landsBy: T0 + DAY, setAt: T0, url: "https://x.com/a/status/1" });
    // The reading from before the restart still counts: the next one shows the reset.
    second.store.observe("openai", weekly(0, T0 + 7 * DAY));
    expect(second.store.get("openai")).toBeNull();
    expect(saved(path)).toEqual({});
  });

  test("an expired file entry is dropped on load", () => {
    const dir = mkdtempSync(join(tmpdir(), "announced-resets-"));
    dirs.push(dir);
    const path = join(dir, "announced-resets.json");
    const first = harness(path);
    first.store.set("openai", { landsBy: T0 + HOUR });
    const second = createAnnouncedResetStore({ path, now: () => T0 + HOUR + ANNOUNCED_RESET_GRACE_MS + 1 });
    stores.push(second);
    expect(second.list()).toEqual({});
    expect(saved(path)).toEqual({});
  });
});
