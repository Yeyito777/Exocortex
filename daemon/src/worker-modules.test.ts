import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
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
// loader took ten times as long to start and 10 MB more.
for (const worker of ["conversation-writer-worker", "conversation-load-worker", "conversation-schema-worker", "stored-read-worker", "display-split-worker", "wal-checkpoint-worker", "command-worker"]) {
  test(`${worker} starts without the tools and providers`, () => {
    const modules = loadedBy(join(import.meta.dir, `${worker}.ts`));
    expect(modules).toContain(`${worker}.ts`);
    expect(modules.filter(file => file.startsWith("tools/registry") || file.startsWith("providers/") || file === "conversations.ts")).toEqual([]);
  });
}
