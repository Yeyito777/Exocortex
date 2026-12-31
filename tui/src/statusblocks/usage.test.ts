import { afterEach, describe, expect, test } from "bun:test";
import { apiCreditPickSummary, usageBlock, usageSummary } from "./usage";
import { renderStatusLine } from "../statusline";
import type { ApiCreditGrantLeft, ApiCreditsUsage, UsageData } from "../messages";
import { createInitialState } from "../state";
import { stripAnsi } from "../historycursor";
import { theme } from "../theme";

const realDateNow = Date.now;

afterEach(() => {
  Date.now = realDateNow;
});

describe("usage status block", () => {
  test("shows now when a zeroed window has no next reset timestamp yet", () => {
    Date.now = () => 1_700_000_000_000;

    const state = createInitialState();
    state.provider = "openai";
    state.authByProvider.openai = true;
    state.usageByProvider.openai = {
      fiveHour: {
        utilization: 0,
        resetsAt: null,
      },
      sevenDay: {
        utilization: 42,
        resetsAt: 1_700_000_000_000 + 2 * 60 * 60 * 1000,
      },
    };

    const block = usageBlock(state);
    expect(block).not.toBeNull();
    expect(stripAnsi(block!.rows[0])).toContain("5-Hour: [");
    expect(stripAnsi(block!.rows[0])).toContain("0% resets in now");
  });

  test("keeps unknown resets as ? when the window still has nonzero utilization", () => {
    Date.now = () => 1_700_000_000_000;

    const state = createInitialState();
    state.provider = "openai";
    state.authByProvider.openai = true;
    state.usageByProvider.openai = {
      fiveHour: {
        utilization: 17,
        resetsAt: null,
      },
      sevenDay: null,
    };

    const block = usageBlock(state);
    expect(block).not.toBeNull();
    expect(stripAnsi(block!.rows[0])).toContain("17% resets in ?");
  });

  test("dims a crossed-out 5-hour bar when only the weekly limit applies", () => {
    Date.now = () => 1_700_000_000_000;

    const state = createInitialState();
    state.provider = "openai";
    state.authByProvider.openai = true;
    state.usageByProvider.openai = {
      fiveHour: null,
      sevenDay: {
        utilization: 42,
        resetsAt: 1_700_000_000_000 + 2 * 60 * 60 * 1000,
      },
    };

    const block = usageBlock(state);
    expect(block).not.toBeNull();
    expect(stripAnsi(block!.rows[0])).toContain("5-Hour: [XXXXXXXXXXXXXXXXXXXX] not applicable");
    expect(stripAnsi(block!.rows[0])).not.toContain("resets in");
    expect(block!.rows[0]).toContain(`${theme.dim}${"X".repeat(20)}`);
    expect(block!.rows[0]).toContain(`${theme.dim}${theme.text}not applicable`);
    expect(stripAnsi(block!.rows[1])).toContain("Weekly: [");
    expect(stripAnsi(block!.rows[1])).toContain("42% resets in 2h:00m");
    expect(stripAnsi(block!.rows[0]).length).toBe(block!.width);
    expect(stripAnsi(block!.rows[1]).length).toBe(block!.width);
  });

  test("combined Claude accounts fill one bar scaled to their capacity and list the two soonest resets", () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const H = 60 * 60 * 1000;

    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = {
      capacity: 200,
      fiveHour: { utilization: 100, resetsAt: now + 80 * 60 * 1000, resets: [now + 80 * 60 * 1000, now + 3 * H + 5 * 60 * 1000] },
      sevenDay: { utilization: 150, resetsAt: now + 3 * 24 * H, resets: [now + 3 * 24 * H, now + 5 * 24 * H, now + 6 * 24 * H] },
    };

    const block = usageBlock(state)!;
    const fiveHour = stripAnsi(block.rows[0]);
    const weekly = stripAnsi(block.rows[1]);
    // 100 of 200: half the bar.
    expect(fiveHour).toContain(`[${"\u2588".repeat(10)}${"\u2591".repeat(10)}]`);
    expect(fiveHour).toContain("100/200% resets in 1h20m · 3h05m");
    expect(weekly).toContain(`[${"\u2588".repeat(15)}${"\u2591".repeat(5)}]`);
    expect(weekly).toContain("150/200% resets in 3d · 5d");
    expect(weekly).not.toContain("6d");
    expect(fiveHour.length).toBe(block.width);
    expect(weekly.length).toBe(block.width);
  });

  test("cached Claude bars and /tokens start over at each single-account reset", () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    const usage = {
      fiveHour: { utilization: 100, resetsAt: now - 1 },
      sevenDay: { utilization: 95, resetsAt: now },
      fable: { utilization: 90, resetsAt: now },
    };
    state.usageByProvider.anthropic = usage;
    expect(usageSummary(state, now - 2)).toContain("weekly 95%");
    const rows = usageBlock(state)!.rows.map(stripAnsi);
    expect(rows[0]).toContain("] 0% resets in now");
    expect(rows[0]).toContain("Fable 0%");
    expect(rows[1]).toContain("] 0% resets in now");
    expect(usageSummary(state, now)).toBe("5-hour 0% (resets in now) · weekly 0% (resets in now) · Fable 0% (resets in now)");
    expect(usage.sevenDay.utilization).toBe(95);
  });

  test("a Fable refusal can outlast the last reported reset without changing measured usage", () => {
    const now = 1_800_000_000_000;
    Date.now = () => now;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    const fable = { utilization: 80, resetsAt: now, limitedUntil: now + 3_600_000 };
    state.usageByProvider.anthropic = {
      fiveHour: null, noFiveHourLimit: true,
      sevenDay: { utilization: 40, resetsAt: now + 18_000_000 }, fable,
    };
    expect(usageSummary(state, now)).toContain("Fable 80% (resets in 1h:00m)");
    expect(stripAnsi(usageBlock(state)!.rows[0])).toContain("80% resets in 1h:00m");
    expect(usageSummary(state, fable.limitedUntil)).toContain("Fable 0% (resets in now)");
    expect(fable.resetsAt).toBe(now);
  });

  test("Gemini bars and summary follow Accounts when a limit has reset before the next quota read", () => {
    const now = 1_800_000_000_000;
    Date.now = () => now;
    const state = createInitialState();
    state.provider = "gemini";
    state.authByProvider.gemini = true;
    const fiveHour = { utilization: 100, resetsAt: now };
    state.usageByProvider.gemini = { fiveHour, sevenDay: { utilization: 37, resetsAt: now + 3_600_000 } };
    expect(usageSummary(state, now)).toContain("5-hour 0% (resets in now) · weekly 37%");
    expect(stripAnsi(usageBlock(state)!.rows[0])).toContain("] 0% resets in now");
    expect(fiveHour.utilization).toBe(100);
  });

  test("the first pooled reset cannot zero every account, and OpenAI keeps observed usage", () => {
    const now = 1_700_000_000_000;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = {
      capacity: 200, fiveHour: null,
      sevenDay: { utilization: 150, resetsAt: now, resets: [now, now + 3_600_000] },
    };
    expect(usageSummary(state, now)).toContain("weekly 150/200% (resets in 1h00m)");
    state.provider = "openai";
    state.authByProvider.openai = true;
    state.usageByProvider.openai = { fiveHour: null, sevenDay: { utilization: 97, resetsAt: now } };
    expect(usageSummary(state, now)).toContain("weekly 97% (resets in now)");
  });

  test("one Claude account keeps the plain 0-100% bar", () => {
    const now = 1_700_000_000_000;
    Date.now = () => now;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = {
      fiveHour: { utilization: 50, resetsAt: now + 2 * 60 * 60 * 1000 },
      sevenDay: { utilization: 25, resetsAt: now + 2 * 60 * 60 * 1000 },
    };
    const block = usageBlock(state)!;
    expect(stripAnsi(block.rows[0])).toContain("50% resets in 2h:00m");
    expect(stripAnsi(block.rows[0])).not.toContain("/100");
  });
});

describe("Claude accounts without the 5-hour limit", () => {
  const NOW = 1_700_000_000_000;
  const M = 60_000;
  const H = 60 * M;
  const weekly = { utilization: 39, resetsAt: NOW + 5 * 24 * H, resets: [NOW + 5 * 24 * H, NOW + 5 * 24 * H + 30 * M] };
  const WEEKLY_ROW = `  Weekly: [${"\u2588".repeat(4)}${"\u2591".repeat(16)}] 39/200% resets in 5d · 5d`;

  function rows(usage: UsageData): string[] {
    Date.now = () => NOW;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = usage;
    const block = usageBlock(state)!;
    expect(block.rows.every(row => stripAnsi(row).length === block.width)).toBe(true);
    return block.rows.map(row => stripAnsi(row).trimEnd());
  }
  function summary(usage: UsageData): string | null {
    Date.now = () => NOW;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = usage;
    return usageSummary(state, NOW);
  }

  test("1 of 2: the bar counts the limited account; the other's half is crossed out on the right", () => {
    const usage: UsageData = {
      capacity: 200,
      fiveHourCapacity: 100,
      fiveHour: { utilization: 1, resetsAt: NOW + 4 * H + 49 * M + 30_000, resets: [NOW + 4 * H + 49 * M + 30_000] },
      sevenDay: weekly,
    };
    expect(rows(usage)).toEqual([
      `  5-Hour: [${"\u2591".repeat(10)}${"X".repeat(10)}] 1/100% resets in 4h49m`,
      WEEKLY_ROW,
    ]);
    expect(summary(usage)).toBe("5-hour 1/100% (resets in 4h49m) · weekly 39/200% (resets in 5d · 5d)");
  });

  test("the X cells are the dim ones of the not-applicable row", () => {
    Date.now = () => NOW;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = { capacity: 200, fiveHourCapacity: 100, fiveHour: { utilization: 1, resetsAt: NOW + H, resets: [NOW + H] }, sevenDay: weekly };
    expect(usageBlock(state)!.rows[0]).toContain(`${theme.text}${theme.dim}${"X".repeat(10)}${theme.reset}`);
  });

  test("2 of 2: the not-applicable row, unchanged", () => {
    const usage: UsageData = { capacity: 200, fiveHourCapacity: 0, fiveHour: null, sevenDay: weekly };
    expect(rows(usage)).toEqual([
      `  5-Hour: [${"X".repeat(20)}] not applicable`,
      WEEKLY_ROW,
    ]);
    expect(summary(usage)).toBe("5-hour n/a · weekly 39/200% (resets in 5d · 5d)");
  });

  test("one account without it: the not-applicable row over the plain weekly bar", () => {
    const usage: UsageData = { fiveHour: null, sevenDay: { utilization: 39, resetsAt: NOW + 5 * 24 * H }, noFiveHourLimit: true };
    expect(rows(usage)).toEqual([
      `  5-Hour: [${"X".repeat(20)}] not applicable`,
      `  Weekly: [${"\u2588".repeat(8)}${"\u2591".repeat(12)}] 39% resets in 5d:0h:00m`,
    ]);
  });

  test("no account without it: exactly the old row, the old form of a lone reset included", () => {
    const usage: UsageData = {
      capacity: 200,
      fiveHour: { utilization: 1, resetsAt: NOW + 4 * H + 49 * M + 30_000, resets: [NOW + 4 * H + 49 * M + 30_000] },
      sevenDay: weekly,
    };
    expect(rows(usage)).toEqual([
      `  5-Hour: [${"\u2591".repeat(20)}] 1/200% resets in 4h:49m`,
      WEEKLY_ROW,
    ]);
  });

  test("a limited account at 100% fills all of its cells", () => {
    expect(rows({
      capacity: 200,
      fiveHourCapacity: 100,
      fiveHour: { utilization: 100, resetsAt: NOW + 80 * M, resets: [NOW + 80 * M] },
      sevenDay: weekly,
    })[0]).toBe(`  5-Hour: [${"\u2588".repeat(10)}${"X".repeat(10)}] 100/100% resets in 1h20m`);
  });

  test("by share: 1 of 3 crosses out about a third, the two others fill the rest", () => {
    expect(rows({
      capacity: 300,
      fiveHourCapacity: 200,
      fiveHour: { utilization: 100, resetsAt: NOW + 80 * M, resets: [NOW + 80 * M, NOW + 3 * H + 5 * M] },
      sevenDay: { ...weekly, utilization: 60 },
    })[0]).toBe(`  5-Hour: [${"\u2588".repeat(7)}${"\u2591".repeat(6)}${"X".repeat(7)}] 100/200% resets in 1h20m · 3h05m`);
  });

  test("the limited account's usage not known yet: still counted, so the bar stays unfilled, not all crossed out", () => {
    const usage: UsageData = { capacity: 200, fiveHourCapacity: 100, fiveHour: null, sevenDay: weekly };
    expect(rows(usage)[0]).toBe(`  5-Hour: [${"\u2591".repeat(10)}${"X".repeat(10)}] ?/100% resets in ?`);
    expect(summary(usage)).toBe("5-hour ?/100% · weekly 39/200% (resets in 5d · 5d)");
  });

  test("an older daemon, with no 5-hour capacity, shows what it showed", () => {
    expect(rows({ capacity: 200, fiveHour: null, sevenDay: weekly })[0]).toBe(`  5-Hour: [${"X".repeat(20)}] not applicable`);
  });

  test("OpenAI rows are untouched by the new fields' absence", () => {
    Date.now = () => NOW;
    const state = createInitialState();
    state.provider = "openai";
    state.authByProvider.openai = true;
    state.usageByProvider.openai = { fiveHour: { utilization: 25, resetsAt: NOW + H }, sevenDay: { utilization: 50, resetsAt: NOW + 24 * H } };
    expect(usageBlock(state)!.rows.map(row => stripAnsi(row).trimEnd())).toEqual([
      `  5-Hour: [${"\u2588".repeat(5)}${"\u2591".repeat(15)}] 25% resets in 1h:00m`,
      `  Weekly: [${"\u2588".repeat(10)}${"\u2591".repeat(10)}] 50% resets in 1d:0h:00m`,
    ]);
  });
});

describe("Claude's Fable allowance", () => {
  const NOW = 1_700_000_000_000;
  const M = 60_000;
  const H = 60 * M;
  const D = 24 * H;
  const resets = [NOW + 4 * D + 7 * H, NOW + 4 * D + 12 * H];
  const weekly = { utilization: 77, resetsAt: resets[0], resets };
  const fable = { utilization: 14, resetsAt: resets[0], resets };

  function block(usage: UsageData) {
    Date.now = () => NOW;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = usage;
    const shown = usageBlock(state)!;
    expect(shown.rows.every(row => stripAnsi(row).length === shown.width)).toBe(true);
    return { state, rows: shown.rows.map(row => stripAnsi(row).trimEnd()), block: shown };
  }

  test("with no 5-hour limit on any account it takes that row, above Weekly, bars lined up", () => {
    const { rows, state } = block({ capacity: 200, fiveHourCapacity: 0, fiveHour: null, sevenDay: weekly, fable });
    expect(rows).toEqual([
      `  Fable:  [${"\u2588".repeat(1)}${"\u2591".repeat(19)}] 14/200% resets in 4d7h · 4d12h`,
      `  Weekly: [${"\u2588".repeat(8)}${"\u2591".repeat(12)}] 77/200% resets in 4d7h · 4d12h`,
    ]);
    expect(usageSummary(state, NOW)).toBe("5-hour n/a · weekly 77/200% (resets in 4d7h · 4d12h) · Fable 14/200% (resets in 4d7h · 4d12h)");
  });

  test("one account without the 5-hour limit: the same two rows on the plain scale", () => {
    const { rows } = block({ fiveHour: null, sevenDay: { utilization: 43, resetsAt: resets[0] }, noFiveHourLimit: true, fable: { utilization: 11, resetsAt: resets[0], allowanceOfWeekly: 50 } });
    expect(rows).toEqual([
      `  Fable:  [${"\u2588".repeat(2)}${"\u2591".repeat(18)}] 11% resets in 4d:7h:00m`,
      `  Weekly: [${"\u2588".repeat(9)}${"\u2591".repeat(11)}] 43% resets in 4d:7h:00m`,
    ]);
  });

  test("while the 5-Hour row is in use it sits beside the bars as two short rows", () => {
    const { rows } = block({ capacity: 200, fiveHour: { utilization: 30, resetsAt: NOW + 2 * H, resets: [NOW + 2 * H, NOW + 3 * H] }, sevenDay: weekly, fable });
    expect(rows).toEqual([
      `  5-Hour: [${"\u2588".repeat(3)}${"\u2591".repeat(17)}] 30/200% resets in 2h00m · 3h00m  Fable 14/200%`,
      `  Weekly: [${"\u2588".repeat(8)}${"\u2591".repeat(12)}] 77/200% resets in 4d7h · 4d12h   resets in 4d7h · 4d12h`,
    ]);
    // Not known yet whether the 5-hour limit applies: the rows stay as they were, the allowance beside them.
    const unknown = block({ fiveHour: null, sevenDay: { utilization: 43, resetsAt: resets[0] }, fable: { utilization: 11, resetsAt: resets[0] } }).rows;
    expect(unknown[0]).toStartWith("  5-Hour: [");
    expect(unknown[0]).toEndWith("Fable 11%");
    expect(unknown[1]).toEndWith("  resets in 4d:7h:00m");
  });

  test("a 5-hour limit on one account only: its row stays, counting that account, with the allowance beside it", () => {
    const { rows } = block({ capacity: 200, fiveHourCapacity: 100, fiveHour: { utilization: 30, resetsAt: NOW + 2 * H, resets: [NOW + 2 * H] }, sevenDay: weekly, fable });
    const fiveHourRow = `  5-Hour: [${"\u2588".repeat(3)}${"\u2591".repeat(7)}${"X".repeat(10)}] 30/100% resets in 2h00m`;
    const weeklyRow = `  Weekly: [${"\u2588".repeat(8)}${"\u2591".repeat(12)}] 77/200% resets in 4d7h · 4d12h`;
    // The allowance starts in the same column on both rows, two past the longer bar row.
    expect(rows).toEqual([`${fiveHourRow.padEnd(weeklyRow.length)}  Fable 14/200%`, `${weeklyRow}  resets in 4d7h · 4d12h`]);
  });

  test("an allowance on one account only: the bar counts that account and crosses out the other's share, like the 5-hour bar", () => {
    const one = { utilization: 14, resetsAt: resets[0], resets: [resets[0]] };
    const { rows, state } = block({ capacity: 200, fiveHourCapacity: 0, fiveHour: null, sevenDay: weekly, fable: one, fableCapacity: 100 });
    expect(rows).toEqual([
      `  Fable:  [${"\u2588".repeat(1)}${"\u2591".repeat(9)}${"X".repeat(10)}] 14/100% resets in 4d7h`,
      `  Weekly: [${"\u2588".repeat(8)}${"\u2591".repeat(12)}] 77/200% resets in 4d7h · 4d12h`,
    ]);
    expect(usageSummary(state, NOW)).toEndWith(" · Fable 14/100% (resets in 4d7h)");
    // Beside a 5-Hour row the figure is on the same scale.
    const side = block({ capacity: 200, fiveHour: { utilization: 30, resetsAt: NOW + 2 * H, resets: [NOW + 2 * H, NOW + 3 * H] }, sevenDay: weekly, fable: one, fableCapacity: 100 }).rows;
    expect(side[0]).toEndWith("  Fable 14/100%");
    expect(side[1]).toEndWith("  resets in 4d7h");
    // By share: 1 of 3 without one crosses out about a third.
    const third = block({ capacity: 300, fiveHourCapacity: 0, fiveHour: null, sevenDay: weekly, fable, fableCapacity: 200 }).rows;
    expect(third[0]).toBe(`  Fable:  [${"\u2588".repeat(1)}${"\u2591".repeat(12)}${"X".repeat(7)}] 14/200% resets in 4d7h · 4d12h`);
  });

  test("too narrow for the bars and the allowance beside them: the allowance goes first, Weekly stays", () => {
    const usage: UsageData = { capacity: 200, fiveHour: { utilization: 30, resetsAt: NOW + 2 * H, resets: [NOW + 2 * H, NOW + 3 * H] }, sevenDay: weekly, fable };
    const { block: full, state } = block(usage);
    const bars = full.narrower!;
    expect(bars).toHaveLength(1);
    expect(bars[0].rows.map(row => stripAnsi(row).trimEnd())).toEqual([
      `  5-Hour: [${"\u2588".repeat(3)}${"\u2591".repeat(17)}] 30/200% resets in 2h00m · 3h00m`,
      `  Weekly: [${"\u2588".repeat(8)}${"\u2591".repeat(12)}] 77/200% resets in 4d7h · 4d12h`,
    ]);
    const shown = (cols: number) => renderStatusLine(state, cols).lines.map(row => stripAnsi(row)).join("\n");
    expect(shown(full.width + 1)).toContain("Fable 14/200%");
    const narrow = shown(full.width - 1);
    expect(narrow).not.toContain("Fable");
    expect(narrow).toContain("Weekly: [");
    expect(narrow).toContain("5-Hour: [");
    // With the row to itself (no 5-hour limit) the allowance is one of the two bars: nothing to drop.
    expect(block({ capacity: 200, fiveHourCapacity: 0, fiveHour: null, sevenDay: weekly, fable }).block.narrower).toBeUndefined();
  });

  test("no Fable allowance reported, or an account that has none: nothing changes", () => {
    const plain = [`  5-Hour: [${"X".repeat(20)}] not applicable`, `  Weekly: [${"\u2588".repeat(8)}${"\u2591".repeat(12)}] 77/200% resets in 4d7h · 4d12h`];
    expect(block({ capacity: 200, fiveHourCapacity: 0, fiveHour: null, sevenDay: weekly }).rows).toEqual(plain);
    expect(block({ capacity: 200, fiveHourCapacity: 0, fiveHour: null, sevenDay: weekly, fable: null }).rows).toEqual(plain);
    // With a 5-hour limit too: the two rows and no side, no narrower form.
    const withFiveHour = block({ capacity: 200, fiveHour: { utilization: 30, resetsAt: NOW + 2 * H, resets: [NOW + 2 * H, NOW + 3 * H] }, sevenDay: weekly });
    expect(withFiveHour.rows).toEqual([
      `  5-Hour: [${"\u2588".repeat(3)}${"\u2591".repeat(17)}] 30/200% resets in 2h00m · 3h00m`,
      `  Weekly: [${"\u2588".repeat(8)}${"\u2591".repeat(12)}] 77/200% resets in 4d7h · 4d12h`,
    ]);
    expect(withFiveHour.block.narrower).toBeUndefined();
    expect(usageSummary(withFiveHour.state, NOW)).not.toContain("Fable");
  });
});

describe("API-credit marker", () => {
  function claudeState(active: boolean) {
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = {
      fiveHour: { utilization: 200, resetsAt: null },
      sevenDay: { utilization: 150, resetsAt: null },
      capacity: 200,
      apiCredits: { active, ready: true, label: "main", spentUsd: 1.234, resetAt: null },
    };
    return state;
  }

  test("two short rows beside the bars while turns run on API credits", () => {
    const block = usageBlock(claudeState(true))!;
    const rows = block.rows.map(stripAnsi);
    expect(rows[0]).toMatch(/\] 200\/200% resets in .*  API credits main\s*$/);
    expect(rows[1]).toMatch(/  ≈\$1\.23 this cycle\s*$/);
    expect(block.height).toBe(2);
    expect(rows.every(row => row.length === block.width)).toBe(true);
  });

  test("the balance of the key in use: ≈ while an estimate, red under a tenth", () => {
    const state = claudeState(true);
    const credits = state.usageByProvider.anthropic!.apiCredits!;
    Object.assign(credits, { balanceUsd: 688.4, grantedUsd: 700, approximate: false });
    let block = usageBlock(state)!;
    expect(stripAnsi(block.rows[1])).toMatch(/  \$688 left\s*$/);
    expect(block.rows[1]).toContain(theme.accent);
    expect(block.rows.map(stripAnsi).every(row => row.length === block.width)).toBe(true);
    expect(usageSummary(state)).toContain("on API credits (main), $688 left, ≈$1.23 this cycle");
    Object.assign(credits, { balanceUsd: 15, approximate: true });
    block = usageBlock(state)!;
    expect(stripAnsi(block.rows[1])).toMatch(/  ≈\$15 left\s*$/);
    expect(block.rows[1]).toContain(theme.error);
  });

  test("an older daemon (no pool) keeps the bars beside the marker", () => {
    const rows = usageBlock(claudeState(true))!.rows.map(stripAnsi);
    expect(rows[0]).toContain("5-Hour: [");
    expect(rows.join("\n")).not.toContain("Credit:");
  });

  test("nothing extra while the subscriptions serve", () => {
    const rows = usageBlock(claudeState(false))!.rows.map(stripAnsi);
    expect(rows.join("\n")).not.toContain("API credits");
  });
});

describe("Claude on API credits: Credit and Expiry rows", () => {
  const NOW = 1_800_000_000_000;
  const H = 3_600_000;
  const D = 24 * H;
  const grant = (leftUsd: number, grantedUsd: number, days: number | null): ApiCreditGrantLeft =>
    ({ leftUsd, grantedUsd, expiresAt: days === null ? null : NOW + days * D + H });

  function creditState(extra: Partial<ApiCreditsUsage> = {}, grants = [grant(500, 500, 170), grant(162, 200, 12), grant(200, 200, 19)]) {
    Date.now = () => NOW;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = {
      capacity: 200,
      fiveHour: { utilization: 200, resetsAt: NOW + 2 * H },
      sevenDay: { utilization: 150, resetsAt: NOW + 3 * D },
      apiCredits: {
        active: true, ready: true, label: "main", spentUsd: 1.234, resetAt: null,
        // The key in use's own balance: older TUIs show it; the rows show the pool.
        balanceUsd: 662, grantedUsd: 700, approximate: false,
        pool: { balanceUsd: grants.reduce((sum, g) => sum + g.leftUsd, 0), grantedUsd: grants.reduce((sum, g) => sum + g.grantedUsd, 0), approximate: false, grants },
        subscriptionsBackAt: NOW + D + 4 * H + 60_000,
        ...extra,
      },
    };
    return state;
  }

  function subscriptionState() {
    const state = creditState();
    state.usageByProvider.anthropic!.apiCredits!.active = false;
    return state;
  }

  test("replace the bars: the pool over everything granted, every grant soonest first, no account names", () => {
    const block = usageBlock(creditState())!;
    const rows = block.rows.map(stripAnsi);
    const credit = `  Credit: [${"\u2588".repeat(19)}${"\u2591"}] $862/$900`;
    const expiry = "  Expiry: $162 12d · $200 19d · $500 170d";
    expect(rows[0].trimEnd()).toBe(credit);
    expect(rows[1].trimEnd()).toBe(expiry);
    expect(rows.every(row => row.length === block.width)).toBe(true);
    // Nothing to the right: the block is as wide as its longer row.
    expect(block.width).toBe(Math.max(credit.length, expiry.length));
    const text = rows.join("\n");
    for (const gone of ["5-Hour", "Weekly", "main", "$662", "left", "API credits", "subs back"]) expect(text).not.toContain(gone);
    // Colours: the bar accent, the amounts accent (not bold), the grant muted, the separators dim.
    expect(block.rows[0]).toContain(`${theme.accent}\u2588`);
    expect(block.rows[0]).toContain(`${theme.accent}$862`);
    expect(block.rows[0]).not.toContain(theme.bold);
    expect(block.rows[0]).toContain(`${theme.muted}/$900`);
    expect(block.rows[1]).toContain(`${theme.accent}$162`);
    expect(block.rows[1]).not.toContain(theme.bold);
    expect(block.rows[1]).toContain(`${theme.dim} · `);
  });

  test("labels share the window labels' width: the bar does not move between subscription and credits", () => {
    const credits = usageBlock(creditState())!.rows.map(stripAnsi);
    const bars = usageBlock(subscriptionState())!.rows.map(stripAnsi);
    expect(bars[0]).toStartWith("  5-Hour: [");
    expect(bars[1]).toStartWith("  Weekly: [");
    expect(credits[0]).toStartWith("  Credit: [");
    expect(credits[1]).toStartWith("  Expiry: $");
    expect(credits[0].indexOf("[")).toBe(bars[0].indexOf("["));
    expect(credits[0].indexOf("]")).toBe(bars[0].indexOf("]"));
    expect(credits[1].indexOf("$")).toBe(bars[1].indexOf("["));
  });

  test("the block is as wide as the longer row, whichever that is", () => {
    // Long Expiry row.
    let block = usageBlock(creditState({}, [grant(100, 100, 3), grant(100, 100, 30), grant(100, 100, 60), grant(100, 100, 300)]))!;
    expect(block.width).toBe("  Expiry: $100 3d · $100 30d · $100 60d · $100 300d".length);
    // One grant: the Credit row is longer.
    block = usageBlock(creditState({}, [grant(40, 200, 12)]))!;
    expect(block.width).toBe(`  Credit: [${"x".repeat(20)}] $40/$200`.length);
  });

  test("sorting and filtering: soonest expiry first, never-expiring last, used-up and expired grants left out", () => {
    const rows = usageBlock(creditState({}, [grant(300, 300, null), grant(0.2, 200, 2), grant(50, 50, -1), grant(20, 20, 0.5), grant(80, 100, 40)]))!.rows.map(stripAnsi);
    expect(rows[1].trimEnd()).toBe("  Expiry: $20 13h · $80 40d · $300 no expiry");
  });

  test("≈ while an estimate or stale, red under a tenth, sign-in needed beside it", () => {
    const state = creditState();
    const pool = state.usageByProvider.anthropic!.apiCredits!.pool!;
    Object.assign(pool, { approximate: true });
    let block = usageBlock(state)!;
    expect(stripAnsi(block.rows[0])).toContain("] ≈$862/$900");
    Object.assign(pool, { balanceUsd: 80, signInNeeded: true });
    block = usageBlock(state)!;
    expect(stripAnsi(block.rows[0])).toContain(`[${"\u2588".repeat(2)}${"\u2591".repeat(18)}] ≈$80/$900 sign-in needed`);
    expect(block.rows[0]).toContain(`${theme.error}≈$80`);
    expect(block.rows[0]).toContain(`${theme.error}${"\u2588".repeat(2)}`);
  });

  test("narrow terminals: the Expiry list shortens to +N, then the block goes", () => {
    const grants = [grant(10, 10, 3), grant(20, 20, 30), grant(30, 30, 60), grant(40, 40, 90), grant(50, 50, 120)];
    const state = creditState({}, grants);
    state.sidebar.open = false;
    const block = usageBlock(state)!;
    const draw = (cols: number) => renderStatusLine(state, cols).lines.map(stripAnsi);
    const full = "  Expiry: $10 3d · $20 30d · $30 60d · $40 90d · $50 120d";
    expect(block.width).toBe(full.length);
    expect(draw(block.width)[1].trimEnd()).toBe(full);
    // Shorter than the list: fewer grants, the rest counted.
    let rows = draw(full.length - 1);
    expect(rows[1].trimEnd()).toBe("  Expiry: $10 3d · $20 30d · $30 60d · $40 90d · +1");
    rows = draw(46);
    expect(rows[1].trimEnd()).toBe("  Expiry: $10 3d · $20 30d · $30 60d · +2");
    expect(rows[0]).toContain("Credit: [");
    // The Credit row is the least it can be: narrower than that, the block is dropped.
    const credit = stripAnsi(block.rows[0]).indexOf("$150/$150") + "$150/$150".length;
    expect(draw(credit)[0]).toContain("Credit:");
    expect(draw(credit - 1).join("\n")).not.toContain("Credit:");
    // Every form's rows are as wide as it says.
    for (const form of [block, ...(block.narrower ?? [])]) expect(form.rows.every(row => stripAnsi(row).length === form.width)).toBe(true);
  });

  test("/tokens: the pool, when a subscription is back, and the cycle's spend", () => {
    expect(usageSummary(creditState())).toEndWith(" · on API credits, $862 / $900 left, subscriptions back in 1d4h, ≈$1.23 this cycle");
  });

  test("/tokens: the key new credit turns take and why", () => {
    const reason = `its credit expires soonest: $200 in 19d, vs "main" 170d`;
    expect(apiCreditPickSummary(creditState({ label: "max2", labelReason: reason }))).toBe(`max2 (${reason})`);
    // Older daemons send no reason; off credits there is nothing to say.
    expect(apiCreditPickSummary(creditState())).toBeNull();
    expect(apiCreditPickSummary(creditState({ active: false, label: "max2", labelReason: reason }))).toBeNull();
  });
});
