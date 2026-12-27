/** Bun prints its own totals last. A failed assertion can include another
 * bun test's entire output (including skip or error lines absent here). */
export function suiteCounts(output: string) {
  let summary = output;
  for (const match of output.matchAll(/^ \d+ pass$/gm)) summary = output.slice(match.index);
  return {
    pass: Number(/^ (\d+) pass$/m.exec(summary)?.[1] ?? 0),
    skip: Number(/^ (\d+) skip$/m.exec(summary)?.[1] ?? 0),
    fail: Number(/^ (\d+) fail$/m.exec(summary)?.[1] ?? 0),
    errors: Number(/^ (\d+) errors?$/m.exec(summary)?.[1] ?? 0),
  };
}
