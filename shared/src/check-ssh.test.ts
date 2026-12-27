import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.skipIf(process.platform === "win32")("an SSH check runs changed sources in a disposable tree without forwarding local files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "check-ssh-"));
  const repo = join(dir, "source");
  const seed = join(dir, "remote checkout");
  const bin = join(dir, "bin");
  const temp = join(dir, "remote-tmp");
  const file = (name: string, data: string) => writeFileSync(join(repo, name), data);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe" });
    if (result.exitCode) throw new Error(result.stderr.toString());
  };
  try {
    for (const path of [bin, temp, join(repo, "shared/src"), join(repo, "scripts/dev")]) mkdirSync(path, { recursive: true });
    for (const script of ["check", "check-coordination", "check-output", "test-select", "check-ssh"]) {
      const path = `scripts/dev/${script}.ts`;
      cpSync(join(import.meta.dir, "../..", path), join(repo, path));
    }
    file("package.json", JSON.stringify({ name: "fixture", scripts: { check: "bun scripts/dev/check.ts" } }));
    file(".gitignore", "config/data/\nnode_modules/\n");
    file("shared/src/wanted.test.ts", 'throw Error("outdated source");');
    file("shared/src/unrelated.test.ts", 'throw Error("should not be picked");');
    git("init", "-qb", "main");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "seed");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("clone", "-q", ".", seed);
    mkdirSync(join(repo, "config/data"), { recursive: true });
    file("config/data/private", "never copy");
    // Execute exactly the shell command passed to SSH on this host instead.
    writeFileSync(join(bin, "ssh"), `#!/bin/sh
while [ "$#" -gt 2 ]; do shift; done
[ "$1" = worker ] || exit 2
exec sh -c "$2"
`, { mode: 0o755 });
    const check = async () => {
      const proc = Bun.spawn([process.execPath, "scripts/dev/check.ts", "--ssh", "worker", "--changed", "shared"], {
        cwd: repo, stdout: "pipe", stderr: "pipe",
        env: { ...process.env, TMPDIR: temp, EXOCORTEX_CHECK_SCOPE: "off", EXOCORTEX_CHECK_REPO: seed, PATH: `${bin}:${process.env.PATH}` },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, output: out + err };
    };
    const clean = await check();
    expect(clean.code, clean.output).toBe(0);
    expect(clean.output).toContain("nothing changed reaches it");
    file("shared/src/wanted.test.ts", `import {expect,test} from "bun:test";
      test("picked", () => expect(require("node:fs").existsSync("../config/data/private")).toBe(false));`);
    const green = await check();
    expect(green.code, green.output).toBe(0);
    expect(green.output).toContain("1 pass");
    file("shared/src/new.test.ts", 'throw Error("new test");');
    const refused = await check();
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("untracked");
    git("add", "-N", "shared/src/new.test.ts");
    const red = await check();
    expect(red.code).not.toBe(0);
    expect(red.output).toContain("new test");
    expect(existsSync(join(seed, "shared/src/new.test.ts"))).toBeFalse();
    expect(await Bun.file(join(seed, "shared/src/wanted.test.ts")).text()).toContain("outdated source");
    git("add", "-f", "config/data/private");
    const unsafe = await check();
    expect(unsafe.code).not.toBe(0);
    expect(unsafe.output).toContain("refusing to send");
    expect(readdirSync(temp)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
