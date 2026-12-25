import { afterEach, describe, expect, test } from "bun:test";
import { stripAnsi } from "../historycursor";
import { createInitialState } from "../state";
import { renderStatusLine } from "../statusline";
import { theme } from "../theme";
import { contextBlock } from "./context";
import { usageBlock } from "./usage";
import { usageResetsBlock } from "./usage-resets";

const realDateNow = Date.now;

afterEach(() => {
  Date.now = realDateNow;
});

function stateWithUsageResets() {
  const state = createInitialState();
  state.provider = "openai";
  state.authByProvider.openai = true;
  state.usageByProvider.openai = {
    fiveHour: { utilization: 25, resetsAt: 1_700_000_000_000 + 60 * 60_000 },
    sevenDay: { utilization: 50, resetsAt: 1_700_000_000_000 + 24 * 60 * 60_000 },
    resetCredits: {
      availableCount: 3,
      nextExpiresAt: 1_700_000_000_000 + 2 * 24 * 60 * 60_000 + 3 * 60 * 60_000 + 4 * 60_000,
    },
  };
  return state;
}

describe("usage reset status block", () => {
  test("renders the available count and nearest expiry", () => {
    Date.now = () => 1_700_000_000_000;
    const block = usageResetsBlock(stateWithUsageResets());

    expect(block).not.toBeNull();
    const state = stateWithUsageResets();
    expect(block!.priority).toBeGreaterThan(contextBlock(state)!.priority);
    expect(block!.priority).toBeLessThan(usageBlock(state)!.priority);
    expect(stripAnsi(block!.rows[0]).trim()).toBe("Usage Resets: 3");
    expect(stripAnsi(block!.rows[1]).trim()).toBe("Next Expiry: 2d:3h:04m");
    expect(block!.rows[0]).toContain(`${theme.accent}3`);
    expect(block!.rows[1]).toContain(`${theme.accent}2d:3h:04m`);
    expect(stripAnsi(block!.rows[0]).length).toBe(block!.width);
    expect(stripAnsi(block!.rows[1]).length).toBe(block!.width);
  });

  test("a cached count is no longer reliable once its first grant expires", () => {
    const now = 1_700_000_000_000;
    const state = stateWithUsageResets();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    const usage = {
      fiveHour: null, sevenDay: null,
      resetCredits: { availableCount: 2, nextExpiresAt: now },
    };
    state.usageByProvider.anthropic = usage;
    Date.now = () => now - 1;
    expect(usageResetsBlock(state)).not.toBeNull();
    Date.now = () => now;
    expect(usageResetsBlock(state)).toBeNull();
    usage.resetCredits = { availableCount: 1, nextExpiresAt: now + 60_000 };
    expect(stripAnsi(usageResetsBlock(state)!.rows[0])).toContain("Usage Resets: 1");
  });

  test("does not appear when no usage resets are available", () => {
    const state = stateWithUsageResets();
    state.usageByProvider.openai!.resetCredits = { availableCount: 0, nextExpiresAt: null };

    expect(usageResetsBlock(state)).toBeNull();
    expect(stripAnsi(renderStatusLine(state, 200).lines.join("\n"))).not.toContain("Usage Resets");
  });

  test("appears to the right of usage and context when all three fit", () => {
    Date.now = () => 1_700_000_000_000;
    const state = stateWithUsageResets();
    const usage = usageBlock(state)!;
    const context = contextBlock(state)!;
    const resets = usageResetsBlock(state)!;
    const cols = usage.width + context.width + resets.width + 6;
    const rendered = stripAnsi(renderStatusLine(state, cols).lines[0]);

    expect(rendered.indexOf("5-Hour")).toBeLessThan(rendered.indexOf("Context"));
    expect(rendered.indexOf("Context")).toBeLessThan(rendered.indexOf("Usage Resets"));
  });

  test("keeps usage resets over context on a narrower status line", () => {
    Date.now = () => 1_700_000_000_000;
    const state = stateWithUsageResets();
    const usage = usageBlock(state)!;
    const resets = usageResetsBlock(state)!;
    const cols = usage.width + resets.width + 3;
    const rendered = stripAnsi(renderStatusLine(state, cols).lines.join("\n"));

    expect(rendered).toContain("5-Hour");
    expect(rendered).toContain("Usage Resets");
    expect(rendered).not.toContain("Context");
  });

  test("keeps usage over usage resets when either fits but both do not", () => {
    Date.now = () => 1_700_000_000_000;
    const state = stateWithUsageResets();
    const usage = usageBlock(state)!;
    const resets = usageResetsBlock(state)!;
    for (const cols of [
      Math.max(usage.width, resets.width),
      usage.width + resets.width + 2,
    ]) {
      const rendered = stripAnsi(renderStatusLine(state, cols).lines.join("\n"));

      expect(rendered).toContain("5-Hour");
      expect(rendered).not.toContain("Usage Resets");
    }
  });
});

describe("Claude's reset grants", () => {
  test("show in the same block when the usage report carries them, and not otherwise", () => {
    Date.now = () => 1_700_000_000_000;
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = { fiveHour: null, sevenDay: { utilization: 50, resetsAt: 1_700_000_000_000 + 24 * 60 * 60_000 }, capacity: 200 };
    expect(usageResetsBlock(state)).toBeNull();
    state.usageByProvider.anthropic.resetCredits = { availableCount: 2, nextExpiresAt: 1_700_000_000_000 + 4 * 24 * 60 * 60_000 + 3 * 60 * 60_000 };
    const block = usageResetsBlock(state)!;
    expect(block.rows.map(row => stripAnsi(row).trim())).toEqual(["Usage Resets: 2", "Next Expiry: 4d:3h:00m"]);
    // Another provider's resets are not this one's.
    state.provider = "openai";
    state.authByProvider.openai = true;
    expect(usageResetsBlock(state)).toBeNull();
  });
});
