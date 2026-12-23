import { expect, test } from "bun:test";
import { RehydratedRenderCache } from "./rehydrated-render-cache";

test("rehydrated render cache evicts least recently used artifacts by count", () => {
  const cache = new RehydratedRenderCache<number>(1024, 2);
  cache.set(1, 1, 10);
  cache.set(2, 2, 10);
  expect(cache.get(1)).toBe(1);
  cache.set(3, 3, 10);
  expect(cache.get(2)).toBeUndefined();
  expect(cache.get(1)).toBe(1);
  expect(cache.get(3)).toBe(3);
});

test("rehydrated render cache bounds memory", () => {
  const cache = new RehydratedRenderCache<number>(100, 100);
  for (const key of [1, 2, 3, 93, 94]) cache.set(key, 1, 24);
  expect(cache.get(1)).toBeUndefined();
  expect(cache.get(2)).toBe(1);
  // A single huge source/result cannot discard all the useful small entries.
  cache.set(4, 2, 100);
  expect(cache.get(4)).toBeUndefined();
  expect(cache.get(2)).toBe(1);
});

test("replacing a cached artifact releases the old budget", () => {
  const cache = new RehydratedRenderCache<number>(100, 100);
  for (let i = 0; i < 100; i++) cache.set(1, i, 20);
  cache.set(2, 1, 20);
  expect(cache.get(1)).toBe(99);
  expect(cache.get(2)).toBe(1);
});
