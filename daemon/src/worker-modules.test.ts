import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

/** Every module of ours that importing `entry` loads. */
function loadedBy(entry: string): string[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>(), waiting = [entry];
  for (let file = waiting.pop(); file; file = waiting.pop()) {
    if (seen.has(file) || !file.endsWith(".ts") || !existsSync(file)) continue;
    seen.add(file);
    for (const { kind, path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (kind === "import-statement" && /^\.|^@exocortex\//.test(path)) waiting.push(Bun.resolveSync(path, dirname(file)));
    }
  }
  return [...seen].map(file => relative(import.meta.dir, file));
}

// Every module is loaded again in every worker: with the tools and providers a
// loader took ten times as long to start and 10 MB more. The display index
// worker runs once per history and does build displays.
const workers = readdirSync(import.meta.dir).filter(file => file.endsWith("-worker.ts") && file !== "display-index-worker.ts");

test("the workers are found", () => expect(workers).toContain("conversation-writer-worker.ts"));

for (const worker of workers) {
  test(`${worker} starts without the tools and providers`, () => {
    const modules = loadedBy(join(import.meta.dir, worker));
    expect(modules).toContain(worker);
    expect(modules.filter(file => file.startsWith("tools/registry") || file.startsWith("providers/") || file === "conversations.ts")).toEqual([]);
  });
}
