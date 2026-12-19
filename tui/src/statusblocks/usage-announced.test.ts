import { afterEach, describe, expect, test } from "bun:test";
import { formatAnnouncedResetTime, usageBlock, usageSummary } from "./usage";
import type { UsageData } from "../messages";
import { createInitialState } from "../state";
import { stripAnsi } from "../historycursor";

const realDateNow = Date.now;
afterEach(() => { Date.now = realDateNow; });

/** Saturday Dec 19 2026, 10:00 local. */
const NOW = new Date(2026, 11, 19, 10, 0).getTime();
const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

function stateWith(usage: UsageData) {
  const state = createInitialState();
  state.provider = "openai";
  state.authByProvider.openai = true;
  state.usageByProvider.openai = usage;
  return state;
}

const baseUsage: UsageData = {
  fiveHour: { utilization: 10, resetsAt: NOW + 2 * 3_600_000 },
  sevenDay: { utilization: 88, resetsAt: NOW + 3 * 86_400_000 },
};

describe("announced reset time", () => {
  test("today shows only the clock time", () => {
    expect(formatAnnouncedResetTime(local(19, 19), NOW)).toBe("~7pm");
    expect(formatAnnouncedResetTime(local(19, 16, 30), NOW)).toBe("~4:30pm");
    expect(formatAnnouncedResetTime(local(19, 0), NOW)).toBe("~12am");
    expect(formatAnnouncedResetTime(local(19, 12), NOW)).toBe("~12pm");
  });

  test("another day this week names the weekday", () => {
    expect(formatAnnouncedResetTime(local(20, 19), NOW)).toBe("~Sun 7pm");
    expect(formatAnnouncedResetTime(local(25, 9, 5), NOW)).toBe("~Fri 9:05am");
  });

  test("a week or more off names the date", () => {
    expect(formatAnnouncedResetTime(local(26, 19), NOW)).toBe("~Dec 26 7pm");
    expect(formatAnnouncedResetTime(local(18, 23), NOW)).toBe("~Dec 18 11pm");
  });
});

describe("announced reset in the usage block", () => {
  test("follows the weekly row", () => {
    Date.now = () => NOW;
    const block = usageBlock(stateWith({ ...baseUsage, announcedReset: { landsBy: local(20, 19), setAt: NOW } }))!;
    const rows = block.rows.map(stripAnsi);
    expect(rows[1]).toMatch(/Weekly: \[.*\] 88% resets in 3d:0h:00m · reset ~Sun 7pm$/);
    expect(rows[0]).not.toContain("reset ~");
    expect(rows.every(row => row.length === block.width)).toBe(true);
  });

  test("is dropped first when the terminal is too narrow", () => {
    Date.now = () => NOW;
    const block = usageBlock(stateWith({ ...baseUsage, announcedReset: { landsBy: local(19, 19), setAt: NOW } }))!;
    expect(block.narrower).toHaveLength(1);
    const plain = block.narrower![0];
    expect(plain.width).toBe(block.width - " · reset ~7pm".length);
    expect(plain.rows.map(stripAnsi).join("\n")).not.toContain("reset ~");
  });

  test("nothing extra without an announcement", () => {
    Date.now = () => NOW;
    const block = usageBlock(stateWith(baseUsage))!;
    expect(block.narrower).toBeUndefined();
    expect(block.rows.map(stripAnsi).join("\n")).not.toContain("reset ~");
  });

  test("the /tokens summary mentions it", () => {
    const summary = usageSummary(stateWith({ ...baseUsage, announcedReset: { landsBy: local(19, 19), setAt: NOW } }), NOW);
    expect(summary).toContain("weekly 88% (resets in 3d:0h:00m; announced reset ~7pm)");
  });
});
