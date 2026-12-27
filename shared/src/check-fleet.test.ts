import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { whaleIsBusy } from "../../scripts/dev/check-fleet";

test("fleet's ten-second CPU pressure threshold and override", () => {
  expect(whaleIsBusy("some avg10=24.99 avg60=90")).toBeFalse();
  expect(whaleIsBusy("some avg10=25.00 avg60=10")).toBeTrue();
  expect(whaleIsBusy("some avg10=96", "0")).toBeFalse();
  expect(whaleIsBusy("", "1")).toBeTrue();
  expect(whaleIsBusy("")).toBeFalse();
});

test.skipIf(process.platform !== "linux")("check uses an idle fleet slot and retries only infrastructure failures locally", async () => {
  const repo = mkdtempSync(join(tmpdir(), "check-fleet-"));
  const path = (name: string) => join(repo, name);
  const put = (name: string, contents: string) => writeFileSync(path(name), contents, { mode: 0o755 });
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe" });
    if (proc.exitCode) throw new Error(proc.stderr.toString());
    return proc.stdout.toString().trim();
  };
  try {
    for (const dir of ["shared/src", "scripts/dev", "private"]) mkdirSync(path(dir), { recursive: true });
    for (const name of ["check", "check-coordination", "check-fleet", "check-output", "check-ssh", "test-select"]) {
      const file = "scripts/dev/" + name + ".ts";
      cpSync(join(import.meta.dir, "../..", file), path(file));
    }
    put(".gitignore", "/private/\n/node_modules/\n");
    put("shared/src/local.test.ts", `import {expect,test} from "bun:test";
      import {getPriority} from "node:os";
      test("local only", () => expect(getPriority(0)).toBe(19));`);
    // Stand in for the sandbox, keeping Git, the checkout preparation,
    // argument quoting and the local fleet locks real.
    put("scripts/dev/check-fleet.sh", `set -eu
echo entry >> private/ssh.calls
if [ "$1" = probe ]; then git rev-parse HEAD~1; exit; fi
# OpenSSH closes inherited descriptors. Each lock must still be held
# by its own supervisor while the command runs.
if flock -n private/kitsune.0 true || flock -n private/kitsune.1 true; then exit 1; fi
cat > private/upload
[ "$(wc -c < private/upload)" -eq "$2" ]
[ "$3" -gt 0 ]
[ "$4" = "$(git rev-parse HEAD^{tree})" ]
[ "$5" = "--base" ] && [ "$6" = "$4" ]
echo "check: Kitsune (fleet)"
exit "$STATUS"
`);
    put("private/ssh", `#!/bin/sh
while [ "$#" -gt 2 ]; do shift; done
[ "$1" = kitsune-fixture ] || exit 1
exec sh -c "$2"
`);
    put("private/machines", "kitsune kitsune-fixture 3 2\n");
    put("private/data", "must stay local");
    git("init", "-qb", "main");
    const commit = () => {
      git("add", ".");
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "test");
    };
    commit();
    put("shared/src/branch.ts", "export const baseline = 1;");
    commit();
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    put("shared/src/local.test.ts", readFileSync(path("shared/src/local.test.ts"), "utf8") + "\n// working tree edit");
    async function check(status: number, ...flags: string[]) {
      const prefix = flags[0] === "locked" ? ["flock", "-n", "-o", path("private/kitsune.1")] : [];
      if (prefix.length) flags.shift();
      const proc = Bun.spawn([...prefix, process.execPath, "scripts/dev/check.ts", "--changed", "shared", ...flags], {
        cwd: repo, stdout: "pipe", stderr: "pipe",
        env: { ...process.env, EXOCORTEX_CHECK_SCOPE: "off", EXOCORTEX_CHECK_REMOTE: undefined, EXOCORTEX_TYPECHECK: undefined,
          FLEET_MACHINES: path("private/machines"), FLEET_STATE: path("private"), FLEET_BUSY: "1",
          STATUS: String(status), PATH: path("private") + ":" + process.env.PATH },
      });
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      return { code, output: out + err };
    }
    const local = await check(0, "--local");
    expect(local.code, local.output).toBe(0);
    expect(local.output).toContain("check: local (low priority)");
    expect(local.output).toContain("1 pass");
    put("private/kitsune.off", "0 off\n");
    expect((await check(0)).output).toContain("check: local");
    expect(existsSync(path("private/ssh.calls"))).toBeFalse();
    put("private/kitsune.off", "1 expired\n");
    expect((await check(0, "locked")).output).toContain("check: local");
    expect(existsSync(path("private/ssh.calls"))).toBeFalse();
    const green = await check(0);
    expect(green.code, green.output).toBe(0);
    expect(green.output).toContain("check: Kitsune");
    expect(green.output).not.toContain("check: local");
    const upload = readFileSync(path("private/upload"), "utf8");
    expect(upload).toContain("baseline = 1");
    expect(upload).toContain("working tree edit");
    expect(upload).not.toContain("must stay local");
    const red = await check(42);
    expect(red.code, red.output).toBe(1);
    expect(red.output).not.toContain("check: local");
    const down = await check(255);
    expect(down.code, down.output).toBe(0);
    expect(down.output).toContain("check: local");
    expect(down.output).toContain("1 pass");
    put("shared/src/credentials.json", "{}");
    git("add", "-N", "shared/src/credentials.json");
    expect((await check(0)).output).toContain("check: local");
    expect(readFileSync(path("private/upload"), "utf8")).not.toContain("credentials.json");
    git("reset", "-q", "HEAD", "--", "shared/src/credentials.json");
    rmSync(path("shared/src/credentials.json"));
    put("untracked", "data");
    expect((await check(0)).output).toContain("check: local");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}, 20_000);
