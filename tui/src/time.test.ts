import { describe, expect, test } from "bun:test";

import { msUntilNextElapsedSecond, msUntilStreamFrame } from "./time";

describe("msUntilNextElapsedSecond", () => {
  test("waits a full second when exactly on a boundary", () => {
    expect(msUntilNextElapsedSecond(1_000, 1_000)).toBe(1_000);
    expect(msUntilNextElapsedSecond(1_000, 2_000)).toBe(1_000);
  });

  test("returns the remaining time to the next elapsed second", () => {
    expect(msUntilNextElapsedSecond(1_000, 1_250)).toBe(750);
    expect(msUntilNextElapsedSecond(1_000, 1_999)).toBe(1);
  });

  test("clamps negative elapsed time", () => {
    expect(msUntilNextElapsedSecond(1_000, 900)).toBe(1_000);
  });
});

test("stream bursts share a deadline and chunks after a pause paint immediately", () => {
  expect(msUntilStreamFrame(-Infinity, 0)).toBe(0);
  expect(msUntilStreamFrame(100, 100)).toBe(50);
  expect(msUntilStreamFrame(100, 135)).toBe(15);
  expect(msUntilStreamFrame(100, 149.5)).toBe(1);
  expect(msUntilStreamFrame(100, 150)).toBe(0);
  expect(msUntilStreamFrame(100, 800)).toBe(0);
});
