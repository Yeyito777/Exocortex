import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ");
  } catch { return false; }
}

test.skipIf(process.platform !== "linux").each(["direct", "disconnect"])("client exit (%s) stops a TERM-resistant command", async mode => {
  const dir = mkdtempSync(join(tmpdir(), "client-exit-"));
  const file = join(dir, "pid");
  const program = `
    import { ClientExecutor } from ${JSON.stringify(join(import.meta.dir, "command-exec.ts"))};
    import { readFileSync } from "node:fs";
    const client = new ClientExecutor(process.cwd());
    client.run({ execId: "a", command: "trap '' TERM; echo $$ > pid; exec sleep 20", timeoutMs: 30_000 }, () => {});
    const ready = () => { try { return Number(readFileSync("pid", "utf8")) > 1; } catch { return false; } };
    for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(5);
    if (!ready()) throw new Error("command failed to start");
    // The TUI disconnects immediately before process.exit, without a timer tick.
    ${mode === "disconnect" ? "client.cancelAll();" : ""}
    process.exit(0);
  `;
  let pid = 0;
  try {
    const child = Bun.spawn([process.execPath, "-e", program], {
      cwd: dir, env: { ...process.env, EXOCORTEX_CONFIG_DIR: dir, EXOCORTEX_TEST: "1" }, stdout: "ignore", stderr: "inherit",
    });
    const code = await child.exited;
    pid = Number(readFileSync(file, "utf8"));
    expect(code).toBe(0);
    expect(pid).toBeGreaterThan(1);
    for (let i = 0; i < 100 && running(pid); i++) await Bun.sleep(5);
    expect(running(pid)).toBe(false);
  } finally {
    if (pid > 1 && running(pid)) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
