import { describe, expect, test } from "bun:test";
import { spawn } from "child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isPrimaryInstance, repoRoot, runtimeDir, worktreeName } from "@exocortex/shared/paths";
import type { LoadedTool, Manifest } from "./external-tools";
import {
  buildDaemonSpawnSpec,
  getDaemonStatePaths,
  getExternalToolHints,
  getExternalToolWatchTargets,
  getToolReloadKey,
  isLikelyManagedDaemonPid,
  killProcessGroup,
  reapStaleManagedDaemonPid,
  shouldSuperviseExternalToolDaemons,
} from "./external-tools";
import { ExternalToolDaemonSupervisor } from "./external-tools-daemon";
import {
  findForeignDaemonOwner,
  readDaemonPidFile,
  rotateDaemonLog,
  writeDaemonPidFile,
  type DaemonOwner,
  type ProcessProbe,
} from "./external-tools-daemon-process";

function makeTool(overrides: {
  manifest?: Partial<Manifest>;
  binDir?: string;
  toolDir?: string;
} = {}): LoadedTool {
  return {
    manifest: {
      name: "gmail",
      bin: "./bin/gmail",
      systemHint: "hint",
      display: { label: "Gmail", color: "#4ddbb7" },
      ...overrides.manifest,
    },
    binDir: overrides.binDir ?? "/tmp/tools/bin",
    toolDir: overrides.toolDir ?? "/tmp/tools/gmail",
  };
}

async function waitForPidExit(pid: number, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error(`pid ${pid} still alive after ${timeoutMs}ms`);
}

function spawnDetachedSleep(cwd: string): number {
  const child = spawn("bash", ["-lc", "exec sleep 30"], {
    cwd,
    stdio: "ignore",
    detached: true,
  });
  if (!child.pid) throw new Error("failed to spawn detached sleep");
  return child.pid;
}

describe("rotateDaemonLog", () => {
  test("moves an oversized service.log aside and leaves a small one alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "exo-daemon-log-"));
    try {
      const logPath = join(dir, "service.log");
      expect(rotateDaemonLog(logPath, 10)).toBe(false); // missing
      writeFileSync(logPath, "short");
      expect(rotateDaemonLog(logPath, 10)).toBe(false);
      writeFileSync(`${logPath}.1`, "older");
      writeFileSync(logPath, "x".repeat(11));
      expect(rotateDaemonLog(logPath, 10)).toBe(true);
      expect(existsSync(logPath)).toBe(false);
      expect(readFileSync(`${logPath}.1`, "utf8")).toBe("x".repeat(11));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildDaemonSpawnSpec", () => {
  test("returns null for blank commands", () => {
    expect(buildDaemonSpawnSpec("")).toBeNull();
    expect(buildDaemonSpawnSpec("   ")).toBeNull();
  });

  test("executes daemon commands through bash -lc and replaces the wrapper", () => {
    expect(buildDaemonSpawnSpec('python -m app --name "my bot"')).toEqual({
      cmd: "bash",
      args: ["-lc", 'exec python -m app --name "my bot"'],
    });
  });

  test("tracks the daemon process instead of a persistent shell wrapper", async () => {
    if (process.platform !== "linux") return;

    const spec = buildDaemonSpawnSpec("sleep 30");
    if (!spec) throw new Error("missing daemon spawn spec");
    const child = spawn(spec.cmd, spec.args, { stdio: "ignore", detached: true });
    if (!child.pid) throw new Error("failed to spawn daemon command");

    try {
      // The wrapper shell execs into the daemon; under load that takes a moment.
      const comm = () => readFileSync(`/proc/${child.pid}/comm`, "utf-8").trim();
      for (let i = 0; i < 200 && comm() !== "sleep"; i++) await Bun.sleep(10);
      expect(comm()).toBe("sleep");
    } finally {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already dead */ }
      await waitForPidExit(child.pid);
    }
  });
});

describe("external-tool daemon supervision scope", () => {
  test("the primary instance supervises daemons by default", () => {
    expect(shouldSuperviseExternalToolDaemons(true, undefined)).toBe(true);
  });

  test("a secondary instance leaves shared daemons to the primary one", () => {
    expect(shouldSuperviseExternalToolDaemons(false, undefined)).toBe(false);
  });

  test("explicit environment override wins", () => {
    expect(shouldSuperviseExternalToolDaemons(false, "1")).toBe(true);
    expect(shouldSuperviseExternalToolDaemons(true, "0")).toBe(false);
  });

  test("a daemon on a private config dir is secondary even from the main checkout", () => {
    // Dec 10 2026: a demo daemon run from the main checkout with its own
    // EXOCORTEX_CONFIG_DIR (not a linked worktree) took over the owner's
    // cal/discord/gmail/twitter/whatsapp daemons.
    const probe = (configDir: string) => {
      const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", EXOCORTEX_CONFIG_DIR: configDir };
      const result = Bun.spawnSync(["bun", "-e", `import { isPrimaryInstance } from ${JSON.stringify(join(repoRoot(), "shared/src/paths.ts"))}; process.stdout.write(String(isPrimaryInstance()))`], { env });
      return result.stdout.toString().trim();
    };
    const privateConfig = mkdtempSync(join(tmpdir(), "exo-private-config-"));
    try {
      expect(probe(privateConfig)).toBe("false");
      // The checkout's own config dir is primary unless this is a linked worktree.
      expect(probe(join(repoRoot(), "config"))).toBe(String(worktreeName() === null));
    } finally {
      rmSync(privateConfig, { recursive: true, force: true });
    }
    // Test processes are never primary.
    expect(isPrimaryInstance()).toBe(false);
    expect(shouldSuperviseExternalToolDaemons()).toBe(false);
  });
});

describe("managed daemon state", () => {
  test("derives service log and pid file paths under config/", () => {
    const toolDir = join(tmpdir(), "tools", "discord");
    expect(getDaemonStatePaths(toolDir)).toEqual({
      configDir: join(toolDir, "config"),
      logPath: join(toolDir, "config", "service.log"),
      pidPath: join(toolDir, "config", "service.pid"),
    });
  });

  test("recognizes detached daemon pids rooted in a tool dir", async () => {
    if (process.platform === "win32") return;

    const root = mkdtempSync(join(tmpdir(), "exo-daemon-pid-"));
    const pid = spawnDetachedSleep(root);
    try {
      expect(isLikelyManagedDaemonPid(pid, root)).toBe(true);
      expect(isLikelyManagedDaemonPid(pid, join(root, "other"))).toBe(false);
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already dead */ }
      await waitForPidExit(pid);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reaps stale daemon pids recorded in service.pid", async () => {
    if (process.platform === "win32") return;

    const root = mkdtempSync(join(tmpdir(), "exo-daemon-reap-"));
    const { configDir, pidPath } = getDaemonStatePaths(root);
    mkdirSync(configDir, { recursive: true });

    const pid = spawnDetachedSleep(root);
    writeFileSync(pidPath, `${pid}\n`);

    try {
      expect(await reapStaleManagedDaemonPid(root, "discord")).toEqual({ kind: "reaped", pid });
      expect(existsSync(pidPath)).toBe(false);
      await waitForPidExit(pid);
    } finally {
      try { process.kill(-pid, "SIGKILL"); } catch { /* already dead */ }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("waits for and force-kills descendants after the group leader exits", async () => {
    if (process.platform !== "linux") return;

    const root = mkdtempSync(join(tmpdir(), "exo-daemon-descendant-"));
    const childPidPath = join(root, "child.pid");
    const leader = spawn("bash", ["-c", [
      'trap "exit 0" TERM',
      `bash -c 'trap "" TERM; echo $$ > "${childPidPath}"; exec sleep 30' &`,
      "wait",
    ].join("\n")], {
      cwd: root,
      stdio: "ignore",
      detached: true,
    });
    if (!leader.pid) throw new Error("failed to spawn descendant test group");

    try {
      const deadline = Date.now() + 2_000;
      while (!existsSync(childPidPath) && Date.now() < deadline) await Bun.sleep(10);
      const descendantPid = Number.parseInt(readFileSync(childPidPath, "utf-8").trim(), 10);

      await killProcessGroup(leader.pid, "test daemon group", {
        pollMs: 10,
        forceKillMs: 50,
        bailMs: 1_000,
      });

      expect(() => process.kill(descendantPid, 0)).toThrow();
    } finally {
      try { process.kill(-leader.pid, "SIGKILL"); } catch { /* already dead */ }
      try { await waitForPidExit(leader.pid); } catch { /* leader already reaped by Bun */ }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("supervisor cleans orphaned descendants before leaving an exited daemon stopped", async () => {
    if (process.platform !== "linux") return;

    const root = mkdtempSync(join(tmpdir(), "exo-daemon-exit-cleanup-"));
    const childPidPath = join(root, "child.pid");
    const supervisor = new ExternalToolDaemonSupervisor();
    const tool = makeTool({
      toolDir: root,
      manifest: {
        name: "orphan-test",
        daemon: {
          command: `bash -c 'sleep 30 & echo $! > "${childPidPath}"; exit 1'`,
          restart: "never",
        },
      },
    });

    try {
      supervisor.setInitialTools([tool]);
      supervisor.startConfiguredDaemons();

      const deadline = Date.now() + 2_000;
      while (!existsSync(childPidPath) && Date.now() < deadline) await Bun.sleep(10);
      const descendantPid = Number.parseInt(readFileSync(childPidPath, "utf-8").trim(), 10);
      await waitForPidExit(descendantPid, 2_000);
      expect(() => process.kill(descendantPid, 0)).toThrow();
    } finally {
      await supervisor.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const SELF: DaemonOwner = { instance: "/tmp/exo-test-instances/self/runtime", pid: process.pid };
const OTHER_INSTANCE = "/tmp/exo-test-instances/demo/runtime";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A stand-in for another exocortexd: labelled like one (argv[0] exocortexd-…),
 * it starts a detached daemon in `root` (its own process group, cwd root, its
 * direct child) and either stays alive or exits at once, orphaning it.
 */
async function spawnFakeExocortexd(root: string, stay: boolean): Promise<{ ownerPid: number; daemonPid: number }> {
  writeFileSync(join(root, "fake-exocortexd.sh"), [
    "setsid sleep 30 &",
    'echo $! > "$PWD/fake-daemon.pid"',
    stay ? "wait" : "exit 0",
  ].join("\n"));
  const owner = spawn("bash", ["-c", "exec -a exocortexd-test:fake bash fake-exocortexd.sh"], { cwd: root, stdio: "ignore", detached: true });
  if (!owner.pid) throw new Error("failed to spawn fake exocortexd");
  const pidFile = join(root, "fake-daemon.pid");
  const deadline = Date.now() + 3_000;
  while (!existsSync(pidFile) || !readFileSync(pidFile, "utf-8").trim()) {
    if (Date.now() > deadline) throw new Error("fake exocortexd never started its daemon");
    await Bun.sleep(10);
  }
  const daemonPid = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
  // setsid execs into sleep; wait until it leads its own group in root.
  for (let i = 0; i < 200 && !isLikelyManagedDaemonPid(daemonPid, root); i++) await Bun.sleep(10);
  if (!stay) await waitForPidExit(owner.pid);
  return { ownerPid: owner.pid, daemonPid };
}

async function killFake(root: string, fake: { ownerPid: number; daemonPid: number } | null): Promise<void> {
  if (fake) {
    try { process.kill(-fake.daemonPid, "SIGKILL"); } catch { /* gone */ }
    try { process.kill(-fake.ownerPid, "SIGKILL"); } catch { /* gone */ }
    try { await waitForPidExit(fake.daemonPid); } catch { /* best-effort */ }
  }
  rmSync(root, { recursive: true, force: true });
}

describe("supervised daemon ownership", () => {
  test("pid files record the owning instance", () => {
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-owner-file-"));
    try {
      writeDaemonPidFile(root, 4242, SELF);
      expect(readDaemonPidFile(root)).toEqual({ pid: 4242, owner: SELF });
      writeFileSync(getDaemonStatePaths(root).pidPath, "4243\n");
      expect(readDaemonPidFile(root)).toEqual({ pid: 4243, owner: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("never reaps a daemon another live instance supervises", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-foreign-"));
    let fake: { ownerPid: number; daemonPid: number } | null = null;
    try {
      fake = await spawnFakeExocortexd(root, true);
      writeDaemonPidFile(root, fake.daemonPid, { instance: OTHER_INSTANCE, pid: fake.ownerPid });

      const outcome = await reapStaleManagedDaemonPid(root, "cal", SELF);
      expect(outcome).toEqual({ kind: "foreign", pid: fake.daemonPid, owner: { instance: OTHER_INSTANCE, pid: fake.ownerPid } });
      await Bun.sleep(100);
      expect(isAlive(fake.daemonPid)).toBe(true);
      expect(readDaemonPidFile(root)?.pid).toBe(fake.daemonPid);
    } finally {
      await killFake(root, fake);
    }
  });

  test("a legacy pid-only file still protects a daemon whose live parent is another exocortexd", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-foreign-legacy-"));
    let fake: { ownerPid: number; daemonPid: number } | null = null;
    try {
      fake = await spawnFakeExocortexd(root, true);
      mkdirSync(getDaemonStatePaths(root).configDir, { recursive: true });
      writeFileSync(getDaemonStatePaths(root).pidPath, `${fake.daemonPid}\n`);

      const outcome = await reapStaleManagedDaemonPid(root, "cal", SELF);
      expect(outcome.kind).toBe("foreign");
      await Bun.sleep(100);
      expect(isAlive(fake.daemonPid)).toBe(true);
    } finally {
      await killFake(root, fake);
    }
  });

  test("still reaps stale daemons a previous run of the same instance left", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-same-instance-"));
    let fake: { ownerPid: number; daemonPid: number } | null = null;
    try {
      fake = await spawnFakeExocortexd(root, false); // the previous run crashed
      writeDaemonPidFile(root, fake.daemonPid, { instance: SELF.instance, pid: fake.ownerPid });

      expect(await reapStaleManagedDaemonPid(root, "cal", SELF)).toEqual({ kind: "reaped", pid: fake.daemonPid });
      await waitForPidExit(fake.daemonPid);
      expect(existsSync(getDaemonStatePaths(root).pidPath)).toBe(false);
    } finally {
      await killFake(root, fake);
    }
  });

  test("reaps an orphan whose other-instance owner is gone", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-orphan-"));
    let fake: { ownerPid: number; daemonPid: number } | null = null;
    try {
      fake = await spawnFakeExocortexd(root, false);
      writeDaemonPidFile(root, fake.daemonPid, { instance: OTHER_INSTANCE, pid: fake.ownerPid });

      expect(await reapStaleManagedDaemonPid(root, "cal", SELF)).toEqual({ kind: "reaped", pid: fake.daemonPid });
      await waitForPidExit(fake.daemonPid);
    } finally {
      await killFake(root, fake);
    }
  });

  test("without process parents (macOS), the recorded live owner decides", () => {
    const alive = new Set([100, 200]);
    const probe: ProcessProbe = { alive: (pid) => alive.has(pid), parentPid: () => null, commandLine: () => null };
    const other = { instance: OTHER_INSTANCE, pid: 200 };
    expect(findForeignDaemonOwner({ pid: 100, owner: other }, SELF, probe)).toEqual(other);
    expect(findForeignDaemonOwner({ pid: 100, owner: { instance: OTHER_INSTANCE, pid: 300 } }, SELF, probe)).toBeNull();
    expect(findForeignDaemonOwner({ pid: 100, owner: { instance: SELF.instance, pid: 200 } }, SELF, probe)).toBeNull();
    expect(findForeignDaemonOwner({ pid: 100, owner: null }, SELF, probe)).toBeNull();
    expect(findForeignDaemonOwner({ pid: 999, owner: other }, SELF, probe)).toBeNull();
  });

  test("the supervisor leaves another instance's daemon running and does not start a second copy", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-supervisor-foreign-"));
    let fake: { ownerPid: number; daemonPid: number } | null = null;
    const startedMarker = join(root, "second-copy-started");
    const supervisor = new ExternalToolDaemonSupervisor(undefined, { owner: SELF, recheckForeign: false });
    try {
      fake = await spawnFakeExocortexd(root, true);
      writeDaemonPidFile(root, fake.daemonPid, { instance: OTHER_INSTANCE, pid: fake.ownerPid });
      const tool = makeTool({
        toolDir: root,
        manifest: { name: "cal", daemon: { command: `touch "${startedMarker}"; exec sleep 30` } },
      });
      supervisor.setInitialTools([tool]);
      const status = await supervisor.manage("cal", "start");

      expect(status.running).toBe(false);
      expect(status.message).toContain("another exocortexd");
      await Bun.sleep(200);
      expect(isAlive(fake.daemonPid)).toBe(true);
      expect(existsSync(startedMarker)).toBe(false);
      expect(readDaemonPidFile(root)).toEqual({ pid: fake.daemonPid, owner: { instance: OTHER_INSTANCE, pid: fake.ownerPid } });

      // Stopping our (non-running) entry must not touch the other instance's daemon or its pid file.
      await supervisor.manage("cal", "stop");
      expect(isAlive(fake.daemonPid)).toBe(true);
      expect(readDaemonPidFile(root)?.pid).toBe(fake.daemonPid);
    } finally {
      await supervisor.stopAll();
      await killFake(root, fake);
    }
  });

  test("the supervisor records itself as the owner of daemons it starts", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-supervisor-owner-"));
    const supervisor = new ExternalToolDaemonSupervisor(undefined, { owner: SELF });
    try {
      supervisor.setInitialTools([makeTool({ toolDir: root, manifest: { name: "cal", daemon: { command: "sleep 30" } } })]);
      const status = await supervisor.manage("cal", "start");
      expect(status.running).toBe(true);
      expect(readDaemonPidFile(root)).toEqual({ pid: status.pid!, owner: SELF });
    } finally {
      await supervisor.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("supervisor start vs a pending restart", () => {
  test("a manual start cancels the pending backoff restart instead of racing it", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-start-race-"));
    // Run 1 crashes (exit 1, so a 1 s backoff restart is pending). Any later
    // run takes a lock and stays up; a run that finds the lock taken exits 1
    // as "already running", like cald.
    writeFileSync(join(root, "run.sh"), [
      "n=$(cat runs 2>/dev/null || echo 0); echo $((n+1)) > runs",
      '[ "$n" -eq 0 ] && exit 1',
      "mkdir lock 2>/dev/null || { echo already running; exit 1; }",
      "exec sleep 30",
    ].join("\n"));
    const command = "bash run.sh";
    const supervisor = new ExternalToolDaemonSupervisor(undefined, { owner: SELF });
    try {
      supervisor.setInitialTools([makeTool({ toolDir: root, manifest: { name: "cal", daemon: { command } } })]);
      supervisor.startConfiguredDaemons();
      const runs = () => { try { return Number.parseInt(readFileSync(join(root, "runs"), "utf-8"), 10); } catch { return 0; } };
      const deadline = Date.now() + 3_000;
      while ((runs() < 1 || (await supervisor.manage("cal", "status")).running) && Date.now() < deadline) await Bun.sleep(10);
      await Bun.sleep(100); // the crash's backoff restart is now armed

      const started = await supervisor.manage("cal", "start");
      expect(started.running).toBe(true);
      const pid = started.pid!;

      await Bun.sleep(1_600); // past the 1 s backoff
      const status = await supervisor.manage("cal", "status");
      expect(runs()).toBe(2);
      expect(status.running).toBe(true);
      expect(status.pid).toBe(pid);
      expect(isAlive(pid)).toBe(true);
    } finally {
      await supervisor.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("supervisor exits its policy leaves down", () => {
  test("a quick clean exit is logged as left stopped, with the daemon's last log line", async () => {
    if (process.platform !== "linux") return;
    const root = mkdtempSync(join(tmpdir(), "exo-daemon-clean-exit-"));
    const supervisor = new ExternalToolDaemonSupervisor(undefined, { owner: SELF });
    const logFile = join(runtimeDir(), "exocortex.log");
    try {
      supervisor.setInitialTools([makeTool({
        toolDir: root,
        manifest: { name: "twitter-clean-exit", daemon: { command: "echo 'notify daemon already running (pid 4242)'; exit 0" } },
      })]);
      supervisor.startConfiguredDaemons();
      const read = () => { try { return readFileSync(logFile, "utf-8"); } catch { return ""; } };
      const deadline = Date.now() + 3_000;
      while (!read().includes("'twitter-clean-exit' is left stopped") && Date.now() < deadline) await Bun.sleep(20);
      const line = read().split("\n").find((entry) => entry.includes("'twitter-clean-exit' is left stopped")) ?? "";
      expect(line).toContain("restart policy 'on-failure'");
      expect(line).toContain("another copy is already running");
      expect(line).toContain("notify daemon already running (pid 4242)");
    } finally {
      await supervisor.stopAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("getToolReloadKey", () => {
  test("same tool metadata produces the same reload key", () => {
    const a = [makeTool()];
    const b = [makeTool()];
    expect(getToolReloadKey(a)).toBe(getToolReloadKey(b));
  });

  test("style changes invalidate the reload key", () => {
    const before = [makeTool()];
    const after = [makeTool({ manifest: { display: { label: "Mail", color: "#ff00ff" } } })];
    expect(getToolReloadKey(before)).not.toBe(getToolReloadKey(after));
  });

  test("daemon config changes invalidate the reload key", () => {
    const before = [makeTool({ manifest: { daemon: { command: "node daemon.js" } } })];
    const after = [makeTool({ manifest: { daemon: { command: "node daemon.js", restart: "always" } } })];
    expect(getToolReloadKey(before)).not.toBe(getToolReloadKey(after));
  });
});

describe("getExternalToolHints", () => {
  test("prefixes every external tool hint with its tool name", () => {
    const hints = getExternalToolHints([
      makeTool({ manifest: { name: "gmail", systemHint: "Gmail hint" } }),
      makeTool({ manifest: { name: "image", systemHint: "Image hint" } }),
    ]);

    expect(hints).toBe([
      "## gmail",
      "Gmail hint",
      "## image",
      "Image hint",
    ].join("\n"));
  });

  test("projects every installed manifest hint", () => {
    const loaded = [
      makeTool({ manifest: { name: "gmail", systemHint: "Gmail hint" } }),
      makeTool({ manifest: { name: "image", systemHint: "Image hint" } }),
    ];
    expect(getExternalToolHints(loaded)).toBe("## gmail\nGmail hint\n## image\nImage hint");
  });

  test("resolves Exocortex source directory placeholders when building hints", () => {
    const hints = getExternalToolHints([
      makeTool({
        manifest: {
          name: "google",
          systemHint: "Source: <exocortex-source-dir>/external-tools/google-cli; root: <exocortex-source-dir>",
        },
      }),
    ]);

    expect(hints).toBe(
      `## google\nSource: ${repoRoot()}/external-tools/google-cli; root: ${repoRoot()}`,
    );
  });
});

describe("getExternalToolWatchTargets", () => {
  test("watches only the root and immediate child directories", () => {
    const root = mkdtempSync(join(tmpdir(), "exo-tools-"));
    try {
      mkdirSync(join(root, "discord-cli", "config", "captcha", "chromium-profile"), { recursive: true });
      mkdirSync(join(root, "exo-cli"), { recursive: true });
      writeFileSync(join(root, "README.md"), "not a directory");

      expect(getExternalToolWatchTargets(root)).toEqual([
        root,
        join(root, "discord-cli"),
        join(root, "exo-cli"),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

