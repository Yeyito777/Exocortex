import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanExternalTools } from "./external-tools-manifest";
import { getExternalToolWatchTargets } from "./external-tools-watcher";

test("reload checks binaries without probing each manifest or statting ordinary entries", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "tool-scan-"));
  const tools = join(root, "tools");
  function install(directory: string, name: string) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(join(directory, "manifest.json"), JSON.stringify({
      name, bin: "run", systemHint: "", display: { label: name, color: "#fff" },
    }));
    fs.writeFileSync(join(directory, "run"), "");
  }
  try {
    install(join(tools, "one"), "zeta");
    install(join(root, "linked"), "alpha");
    fs.symlinkSync(join(root, "linked"), join(tools, "two"), "dir");
    fs.symlinkSync(join(root, "missing"), join(tools, "broken"), "dir");
    fs.mkdirSync(join(tools, "empty"));
    fs.writeFileSync(join(tools, "README"), "");
    const probes = spyOn(fs, "existsSync");
    const stats = spyOn(fs, "statSync");
    try {
      const targets = getExternalToolWatchTargets(tools);
      const loaded = scanExternalTools(tools);
      expect(targets).toEqual([tools, join(tools, "empty"), join(tools, "one"), join(tools, "two")]);
      expect(loaded.map(tool => tool.manifest.name)).toEqual(["alpha", "zeta"]);
      const paths = (calls: readonly unknown[][]) => calls.map(([path]) => String(path)).filter(path => path.startsWith(tools));
      expect(paths(probes.mock.calls).sort()).toEqual([join(tools, "one", "run"), join(tools, "two", "run")]);
      expect(paths(stats.mock.calls).every(path => path === join(tools, "two") || path === join(tools, "broken"))).toBe(true);
    } finally {
      stats.mockRestore();
      probes.mockRestore();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
