import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import * as fs from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { resolveHelperToolPresentation, resolveHelperToolPresentationFromCache } from "./helper-tool-manifest";

async function withProject(run: (root: string) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "exocortex-helper-tool-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function addHelperTool(root: string, dir: string, name: string, label: string, color: string): void {
  const toolDir = join(root, dir);
  mkdirSync(toolDir, { recursive: true });
  writeFileSync(join(toolDir, name), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(toolDir, "exo-manifest.json"), JSON.stringify({
    version: 1,
    display: { label, color },
  }));
}

describe("helper tool manifests", () => {
  test("resolves a manifest beside a direct-path helper tool", () => withProject(async (root) => {
    addHelperTool(root, "scripts", "deploy", "Deploy", "#7aa2f7");

    expect(await resolveHelperToolPresentation("./scripts/deploy production", root)).toEqual({
      bashStyles: [{ cmd: "./scripts/deploy", label: "Deploy", color: "#7aa2f7" }],
    });
  }));

  test("does not guess the working directory across shell cd commands", () => withProject(async (root) => {
    addHelperTool(root, ".", "release", "Wrong root", "#ff0000");
    addHelperTool(root, "ops", "release", "Release", "#a6e3a1");

    expect(await resolveHelperToolPresentation("cd ops && ./release stable", root)).toBeUndefined();
    expect(await resolveHelperToolPresentation(">/dev/null cd ops; ./release stable", root)).toBeUndefined();
    expect(await resolveHelperToolPresentation("env --chdir=ops ./release stable", root)).toBeUndefined();
  }));

  test("collects styles for separate helper tools and transparent wrappers", () => withProject(async (root) => {
    addHelperTool(root, "one", "first", "First", "#112233");
    addHelperTool(root, "two", "second", "Second", "#abcdef");

    expect(await resolveHelperToolPresentation(
      "./one/first go && env MODE=ci command ./two/second now > output.txt",
      root,
    )).toEqual({
      bashStyles: [
        { cmd: "./one/first", label: "First", color: "#112233" },
        { cmd: "./two/second", label: "Second", color: "#abcdef" },
      ],
    });
  }));

  test("keeps the raw quoted executable token for deterministic TUI matching", () => withProject(async (root) => {
    addHelperTool(root, "scripts with spaces", "check", "Check", "#fedcba");

    expect(await resolveHelperToolPresentation("\"./scripts with spaces/check\" all", root)).toEqual({
      bashStyles: [{ cmd: "\"./scripts with spaces/check\"", label: "Check", color: "#fedcba" }],
    });
  }));

  test("accepts an arbitrary non-empty basename", () => withProject(async (root) => {
    addHelperTool(root, "scripts", "release", "Release", "#a6e3a1");

    expect(await resolveHelperToolPresentation("./scripts/release", root)).toEqual({
      bashStyles: [{ cmd: "./scripts/release", label: "Release", color: "#a6e3a1" }],
    });
  }));

  test("supports attached redirections and here-strings without scanning heredoc bodies", () => withProject(async (root) => {
    addHelperTool(root, "scripts", "check", "Check", "#fedcba");

    expect(await resolveHelperToolPresentation("./scripts/check>result.txt", root)).toEqual({
      bashStyles: [{ cmd: "./scripts/check", label: "Check", color: "#fedcba" }],
    });
    expect(await resolveHelperToolPresentation("./scripts/check <<< input", root)).toEqual({
      bashStyles: [{ cmd: "./scripts/check", label: "Check", color: "#fedcba" }],
    });
  }));

  test("ignores PATH commands, interpreter arguments, and expansions", () => withProject(async (root) => {
    addHelperTool(root, "scripts", "deploy", "Deploy", "#7aa2f7");

    expect(await resolveHelperToolPresentation("deploy production", join(root, "scripts"))).toBeUndefined();
    expect(await resolveHelperToolPresentation("bash ./scripts/deploy production", root)).toBeUndefined();
    expect(await resolveHelperToolPresentation("$ROOT/scripts/deploy production", root)).toBeUndefined();
  }));

  test("never treats a command-looking heredoc body as an invocation", () => withProject(async (root) => {
    addHelperTool(root, "scripts", "deploy", "Deploy", "#7aa2f7");
    const command = [
      "cat <<'EOF'",
      "./scripts/deploy production",
      "EOF",
    ].join("\n");

    expect(await resolveHelperToolPresentation(command, root)).toBeUndefined();
  }));

  test("invalid or missing manifests fall back without throwing", () => withProject(async (root) => {
    const scripts = join(root, "scripts");
    mkdirSync(scripts);
    writeFileSync(join(scripts, "broken"), "#!/bin/sh\n", { mode: 0o755 });

    expect(await resolveHelperToolPresentation("./scripts/broken", root)).toBeUndefined();

    writeFileSync(join(scripts, "exo-manifest.json"), JSON.stringify({
      version: 2,
      display: { label: "Broken", color: "blue" },
    }));
    expect(await resolveHelperToolPresentation("./scripts/broken", root)).toBeUndefined();

    writeFileSync(join(scripts, "exo-manifest.json"), "not json");
    expect(await resolveHelperToolPresentation("./scripts/broken", root)).toBeUndefined();
  }));

  test("a full tool manifest styles only the executable its bin names", () => withProject(async (root) => {
    const toolDir = join(root, "mail-cli");
    mkdirSync(join(toolDir, "bin"), { recursive: true });
    writeFileSync(join(toolDir, "bin", "mail"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(toolDir, "bin", "other"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(toolDir, "manifest.json"), JSON.stringify({
      name: "mail", bin: "./bin/mail", systemHint: "", display: { label: "Mail", color: "#4ddbb7" },
    }));

    expect(await resolveHelperToolPresentation(`${toolDir}/bin/mail read 1`, root)).toEqual({
      bashStyles: [{ cmd: `${toolDir}/bin/mail`, label: "Mail", color: "#4ddbb7" }],
    });
    expect(await resolveHelperToolPresentation(`${toolDir}/bin/other`, root)).toBeUndefined();
  }));

  test("follows an absolute cd only while its && chain holds", () => withProject(async (root) => {
    addHelperTool(root, "ops", "release", "Release", "#a6e3a1");
    const release = { bashStyles: [{ cmd: "./release", label: "Release", color: "#a6e3a1" }] };
    const ops = join(root, "ops");

    expect(await resolveHelperToolPresentation(`cd ${ops} && ./release stable`, "/")).toEqual(release);
    expect(await resolveHelperToolPresentation(`cd ${ops} && ./release stable | tee log`, "/")).toEqual(release);
    expect(await resolveHelperToolPresentation(`cd ${ops} && for x in a; do ./release $x; done`, "/")).toEqual(release);
    expect(await resolveHelperToolPresentation(`cd ${ops}; ./release stable`, "/")).toBeUndefined();
    expect(await resolveHelperToolPresentation(`cd ${ops} && true; ./release stable`, "/")).toBeUndefined();
    expect(await resolveHelperToolPresentation(`cd ${ops} && true || ./release stable`, "/")).toBeUndefined();
  }));

  test("resolves variables that hold one static tool path", () => withProject(async (root) => {
    addHelperTool(root, "scripts", "deploy", "Deploy", "#7aa2f7");
    const deploy = join(root, "scripts", "deploy");

    expect(await resolveHelperToolPresentation(`T=${deploy}; "$T" production`, root)).toEqual({
      bashStyles: [{ cmd: "\"$T\"", label: "Deploy", color: "#7aa2f7" }],
    });
    expect(await resolveHelperToolPresentation(`export T=${deploy}\n\${T} production`, root)).toEqual({
      bashStyles: [{ cmd: "${T}", label: "Deploy", color: "#7aa2f7" }],
    });
    expect(await resolveHelperToolPresentation(`T=$(command -v deploy 2>/dev/null || echo ${deploy}); $T x`, root)).toEqual({
      bashStyles: [{ cmd: "$T", label: "Deploy", color: "#7aa2f7" }],
    });
    // The fallback must name the tool command -v looks for.
    expect(await resolveHelperToolPresentation(`T=$(command -v other || echo ${deploy}); $T x`, root)).toBeUndefined();
    expect(await resolveHelperToolPresentation(`T=$(dirname ${deploy})/deploy; $T x`, root)).toBeUndefined();
    expect(await resolveHelperToolPresentation("T=$X; $T production", root)).toBeUndefined();
  }));

  test("styles the tool that reads a heredoc, never its body", () => withProject(async (root) => {
    addHelperTool(root, "scripts", "deploy", "Deploy", "#7aa2f7");
    const style = { bashStyles: [{ cmd: "./scripts/deploy", label: "Deploy", color: "#7aa2f7" }] };

    expect(await resolveHelperToolPresentation("./scripts/deploy <<'EOF'\nbody\nEOF", root)).toEqual(style);
    expect(await resolveHelperToolPresentation("cat <<-EOF\n\t./scripts/deploy\n\tEOF\n./scripts/deploy now", root)).toEqual(style);
    // An unterminated heredoc styles nothing rather than guess.
    expect(await resolveHelperToolPresentation("./scripts/deploy <<EOF\nbody", root)).toBeUndefined();
  }));
});

describe("manifest lookup scheduling", () => {
  async function until(done: () => boolean): Promise<void> {
    const deadline = Date.now() + 500;
    while (!done()) {
      if (Date.now() >= deadline) throw new Error("manifest read did not settle");
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  test("timed-out reads still share a slot and can finish warming the cache", () => withProject(async (root) => {
    const commands = ["one", "two", "three", "four", "five"].map((dir) => {
      addHelperTool(root, dir, "tool", dir, "#112233");
      return `./${dir}/tool`;
    });
    const gate = Promise.withResolvers<void>();
    const open = fs.open;
    const opens = spyOn(fs, "open").mockImplementation(async (...args) => {
      await gate.promise;
      return open(...args);
    });
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const first = resolveHelperToolPresentation(commands[0]!, root);
      (timers.mock.calls[0]![0] as () => void)();
      expect(await first).toBeUndefined();
      // A retry must not start a second read even while slots remain.
      expect(await resolveHelperToolPresentation(commands[0]!, root)).toBeUndefined();
      expect(opens).toHaveBeenCalledTimes(1);

      const blocked = commands.slice(1, 4).map((cmd) => resolveHelperToolPresentation(cmd, root));
      expect(timers).toHaveBeenCalledTimes(4);
      for (const [ring] of timers.mock.calls.slice(1)) (ring as () => void)();
      expect((await Promise.all(blocked)).every((result) => !result)).toBe(true);
      expect(await resolveHelperToolPresentation(commands[4]!, root)).toBeUndefined();
      expect(opens).toHaveBeenCalledTimes(4);
      gate.resolve();
      await until(() => commands.slice(0, 4).every((cmd) => resolveHelperToolPresentationFromCache(cmd, root)));
      expect(opens).toHaveBeenCalledTimes(4);
      expect((await resolveHelperToolPresentation(commands[4]!, root))?.bashStyles?.[0]?.label).toBe("five");
    } finally {
      gate.resolve();
      timers.mockRestore();
      opens.mockRestore();
    }
  }));

  test("a burst for one path leaves room for other tools, and later calls see edits", () => withProject(async (root) => {
    addHelperTool(root, "one", "first", "First", "#112233");
    addHelperTool(root, "two", "second", "Second", "#abcdef");
    const opens = spyOn(fs, "open");
    try {
      const commands = [...Array<string>(4).fill("./one/first"), "./two/second"];
      const results = await Promise.all(commands.map((cmd) => resolveHelperToolPresentation(cmd, root)));
      expect(results.map((result) => result?.bashStyles?.[0]?.label)).toEqual([
        "First", "First", "First", "First", "Second",
      ]);
      expect(opens).toHaveBeenCalledTimes(2);

      addHelperTool(root, "one", "first", "Edited", "#112233");
      expect((await resolveHelperToolPresentation("./one/first", root))?.bashStyles?.[0]?.label).toBe("Edited");
    } finally {
      opens.mockRestore();
    }
  }));

  test("a late timer cannot grant a fresh deadline to each fallback", () => withProject(async (root) => {
    let elapsed = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const timers = spyOn(globalThis, "setTimeout");
    const opens = spyOn(fs, "open").mockImplementation(async () => {
      elapsed += 55;
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    try {
      expect(await resolveHelperToolPresentation("./demo/bin/tool", root)).toBeUndefined();
      expect(opens).toHaveBeenCalledTimes(2);
      expect(timers.mock.calls.map(([, ms]) => ms)).toEqual([100, 45]);
    } finally {
      opens.mockRestore();
      timers.mockRestore();
      clock.mockRestore();
    }
  }));

  test("a single synchronous miss warms a full bin/ layout for the next call", () => withProject(async (root) => {
    const dir = join(root, "demo");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "tool"), "", { mode: 0o755 });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      bin: "./bin/tool", display: { label: "Tool", color: "#123456" },
    }));
    const cached = () => resolveHelperToolPresentationFromCache("./demo/bin/tool", root);
    const opens = spyOn(fs, "open");
    try {
      expect(cached()).toBeUndefined();
      // Don't ask the presenter again until the first miss reached the parent.
      await until(() => opens.mock.calls.length >= 3);
      await until(() => !!cached());
      expect(cached()?.bashStyles?.[0]?.label).toBe("Tool");
      expect(opens).toHaveBeenCalledTimes(3);
    } finally {
      opens.mockRestore();
    }
  }));
});
