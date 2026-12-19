import { afterEach, describe, expect, test } from "bun:test";
import { ANNOUNCED_RESET_GLYPH, usageBlock, usageSummary } from "./usage";
import type { UsageData } from "../messages";
import { createInitialState } from "../state";
import { stripAnsi } from "../historycursor";
import { theme } from "../theme";
import { termWidth } from "../textwidth";

const realDateNow = Date.now;
afterEach(() => { Date.now = realDateNow; });

const NOW = 1_797_700_000_000;
const HOUR = 3_600_000;
const G = ANNOUNCED_RESET_GLYPH;

function stateWith(usage: UsageData) {
  const state = createInitialState();
  state.provider = "openai";
  state.authByProvider.openai = true;
  state.usageByProvider.openai = usage;
  return state;
}

const baseUsage: UsageData = {
  fiveHour: { utilization: 10, resetsAt: NOW + 2 * HOUR },
  sevenDay: { utilization: 88, resetsAt: NOW + 3 * 24 * HOUR },
};
const announced = (landsBy: number): UsageData => ({ ...baseUsage, announcedReset: { landsBy, setAt: NOW } });

describe("announced reset", () => {
  test("is one cell wide", () => {
    // The row's width counts it as one cell (string length), as the terminal must.
    expect(G.length).toBe(1);
    expect(termWidth(G)).toBe(1);
  });

  test("the weekly row counts down to it, marked in the accent colour", () => {
    Date.now = () => NOW;
    const block = usageBlock(stateWith(announced(NOW + 9 * HOUR + 30 * 60_000)))!;
    const rows = block.rows.map(stripAnsi);
    expect(rows[1]).toMatch(new RegExp(`Weekly: \\[.*\\] 88% resets in 9h:30m ${G}$`));
    expect(block.rows[1]).toContain(`${theme.accent}9h:30m ${G}`);
    expect(rows[0]).toContain("10% resets in 2h:00m");
    expect(rows[0]).not.toContain(G);
    expect(rows.every(row => row.length === block.width)).toBe(true);
  });

  test("a day or more off counts in days", () => {
    Date.now = () => NOW;
    const rows = usageBlock(stateWith(announced(NOW + 26 * HOUR)))!.rows.map(stripAnsi);
    expect(rows[1]).toContain(`resets in 1d:2h:00m ${G}`);
  });

  test("past its time (before the daemon drops it) it says now", () => {
    Date.now = () => NOW;
    expect(stripAnsi(usageBlock(stateWith(announced(NOW - HOUR)))!.rows[1])).toContain(`resets in now ${G}`);
  });

  test("without one the row counts down to the window's own reset", () => {
    Date.now = () => NOW;
    const rows = usageBlock(stateWith(baseUsage))!.rows.map(stripAnsi);
    expect(rows[1]).toMatch(/88% resets in 3d:0h:00m\s*$/);
    expect(rows.join("\n")).not.toContain(G);
  });

  test("the /tokens summary counts down to it too", () => {
    expect(usageSummary(stateWith(announced(NOW + 9 * HOUR + 30 * 60_000)), NOW)).toContain(`weekly 88% (resets in 9h:30m ${G})`);
    expect(usageSummary(stateWith(baseUsage), NOW)).toContain("weekly 88% (resets in 3d:0h:00m)");
  });
});
