import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  appBundleName,
  buildBreakdown,
  createMacReader,
  createResourcesBreakdownWatch,
  parsePsRows,
  parsePsTime,
  readRelayRecords,
  resolveOwners,
  setResourcesBreakdownTimingForTest,
  unitOwner,
  type OwnerContext,
} from "./resources-breakdown";
import { createLinuxReader, interpreterLabel, parseProcStat, type ProcessReading, type RawProcess } from "./linux-processes";
import { startCommandWorker, stopCommandWorker } from "./commands";
import type { Event, ResourcesBreakdownEvent } from "./protocol";

const USER = "/user.slice/user-1000.slice/user@1000.service";
const DAEMON_CGROUP = `${USER}/app.slice/exocortex-daemon.service`;

function context(overrides: Partial<OwnerContext> = {}): OwnerContext {
  return {
    daemonPid: 100,
    daemonCgroup: DAEMON_CGROUP,
    relays: [{ id: "706dbef557af468d", convId: "conv-a", pid: 200 }],
    shellRunners: [{ convId: "conv-b", unit: "exocortex-bash-100-xyz.service" }],
    conversationTitle: (convId) => ({ "conv-a": "Resources breakdown", "conv-b": "PMV5 manager" } as Record<string, string>)[convId] ?? "",
    ...overrides,
  };
}

function proc(pid: number, fields: Partial<RawProcess> = {}): RawProcess {
  return { pid, ppid: 1, key: `${pid}:0`, name: `p${pid}`, cpuSeconds: 0, memoryBytes: 0, cgroup: null, ...fields };
}

describe("parsing", () => {
  test("/proc/<pid>/stat: a command name with spaces and parentheses", () => {
    const text = "4242 (tmux: server (1)) S 1 4242 4242 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 1 0 98765 1000000 512 18446744073709551615";
    expect(parseProcStat(text)).toEqual({ comm: "tmux: server (1)", ppid: 1, flags: 4194560, ticks: 300, start: "98765", rssPages: 512 });
    expect(parseProcStat("garbage")).toBeNull();
  });

  test("interpreters are named by their script; generic script names keep their directory", () => {
    expect(interpreterLabel("bun", ["/usr/bin/bun", "/x/daemon/src/providers/anthropic/relay.ts", "/x/start.json"])).toBe("bun relay.ts");
    expect(interpreterLabel("bun", ["bun", "run", "/x/exocortex/daemon/src/main.ts"])).toBe("bun daemon/main.ts");
    expect(interpreterLabel("bun", ["bun", "check", "--no-script", "-i", "-p", "daemon"])).toBe("bun check daemon");
    expect(interpreterLabel("python3", ["python3", "-u", "-m", "http.server"])).toBe("python3 http.server");
    expect(interpreterLabel("node", ["node"])).toBe("node");
  });

  test("ps times and rows", () => {
    expect(parsePsTime("0:01.50")).toBe(1.5);
    expect(parsePsTime("142:31.87")).toBeCloseTo(142 * 60 + 31.87);
    expect(parsePsTime("1:02:03.00")).toBe(3723);
    expect(parsePsTime("2-01:00:00")).toBe(2 * 86_400 + 3600);
    expect(parsePsTime("nope")).toBeNull();
    const rows = parsePsRows("  1     0   0:01.00  19408 /sbin/launchd\n 512   1   1:00.00 1024 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n");
    expect(rows).toEqual([
      { pid: 1, ppid: 0, cpuSeconds: 1, rssKiB: 19408, executable: "/sbin/launchd" },
      { pid: 512, ppid: 1, cpuSeconds: 60, rssKiB: 1024, executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
    ]);
  });

  test("a macOS process's app is the outermost bundle", () => {
    expect(appBundleName("/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)")).toBe("Google Chrome");
    expect(appBundleName("/usr/libexec/logd")).toBeNull();
  });
});

describe("owners", () => {
  test("units: a relay's and a shell command's are their conversation's; xenv units merge; sessions fall through", () => {
    const ctx = context();
    expect(unitOwner("exocortex-claude-706dbef557af468d.service", ctx)).toEqual({ key: "conv:conv-a", kind: "conversation", name: "Resources breakdown", convId: "conv-a" });
    expect(unitOwner("exocortex-bash-100-xyz.service", ctx)?.name).toBe("PMV5 manager");
    expect(unitOwner("exocortex-bash-99-old.service", ctx, "conv-a")?.key).toBe("conv:conv-a");
    expect(unitOwner("exocortex-bash-99-old.service", ctx)?.name).toBe("Exocortex commands");
    const dwm = unitOwner("exo-xenv-backrooms-l0-dwm-06705f8c.service", ctx);
    expect(dwm).toEqual({ key: "xenv:backrooms-l0", kind: "unit", name: "xenv backrooms-l0" });
    expect(unitOwner("exo-xenv-backrooms-l0-xephyr-0a5fa699.service", ctx)?.key).toBe(dwm!.key);
    expect(unitOwner("app-org.chromium.Chromium-3830042.scope", ctx)?.name).toBe("Chromium");
    expect(unitOwner("vimbrowser-restart-1795487795.service", ctx)?.name).toBe("vimbrowser-restart");
    expect(unitOwner("pmd.service", ctx)?.name).toBe("pmd");
    expect(unitOwner("exocortex-helper-706dbef5.scope", ctx)?.name).toBe("Helper requests");
    expect(unitOwner("exocortex-daemon.service", ctx)?.key).toBe("daemon");
    expect(unitOwner("session-4.scope", ctx)).toBeNull();
    expect(unitOwner("run-p540205-i252083517.service", ctx)).toBeNull();
    expect(unitOwner("init.scope", ctx)).toBeNull();
  });

  test("Codex's scope: each command is its thread's conversation's, the server is Codex", () => {
    const cgroup = `${USER}/app.slice/exocortex-codex-8ad51cd0.scope`;
    const owners = resolveOwners([
      proc(700, { ppid: 100, cgroup, name: "codex" }),
      proc(701, { ppid: 700, cgroup, name: "cc1", codexThreadId: "thread-b" }),
      proc(702, { ppid: 700, cgroup, name: "cc1", codexThreadId: "thread-unknown" }),
    ], context({ codexConversation: id => id === "thread-b" ? "conv-b" : undefined }));
    expect([...owners.values()].map(entry => entry.owner.name)).toEqual(["Codex", "PMV5 manager", "Codex"]);
    // The scope's counter covers several owners, so nobody's CPU comes from it.
    expect([...owners.values()].every(entry => entry.viaCgroup === null)).toBe(true);
  });

  test("checks in anonymous scopes inherit the launching conversation even when workers are read first", () => {
    const scope = `${USER}/app.slice/run-p711-i1234.scope`;
    const owners = resolveOwners([
      proc(712, { ppid: 711, cgroup: scope, name: "bun test tui" }),
      proc(711, { ppid: 710, cgroup: scope, name: "bun check.ts" }),
      proc(710, { ppid: 100, cgroup: `${USER}/app.slice/exocortex-codex-abcd.scope`, codexThreadId: "thread-b" }),
      proc(720, { ppid: 100, cgroup: `${USER}/app.slice/exocortex-bash-15-old.service`, envConvId: "conv-a" }),
      proc(721, { ppid: 720, cgroup: `${USER}/app.slice/run-p721-i5678.scope` }),
    ], context({ codexConversation: id => id === "thread-b" ? "conv-b" : undefined }));
    expect(owners.get("712:0")?.owner.name).toBe("PMV5 manager");
    expect(owners.get("721:0")?.owner.name).toBe("Resources breakdown");
  });

  test("a conversation without a title shows its id", () => {
    expect(unitOwner("exocortex-claude-706dbef557af468d.service", context({ conversationTitle: () => "" }))?.name).toBe("conv-a");
  });

  test("Linux: a process goes by its unit, else its ancestry, else its name", () => {
    const processes = [
      proc(100, { cgroup: DAEMON_CGROUP }),
      proc(101, { ppid: 100, cgroup: DAEMON_CGROUP, name: "python3 gateway.py" }),
      proc(300, { cgroup: `${USER}/app.slice/exocortex-claude-706dbef557af468d.service`, name: "claude" }),
      proc(301, { ppid: 300, cgroup: `${USER}/app.slice/exocortex-claude-706dbef557af468d.service`, name: "cargo" }),
      proc(400, { cgroup: `${USER}/app.slice/exocortex-bash-99-old.service`, name: "bun bash-runner.ts" }),
      proc(401, { ppid: 400, cgroup: `${USER}/app.slice/exocortex-bash-99-old.service`, name: "sqlite3", envConvId: "conv-b" }),
      proc(500, { cgroup: "/user.slice/user-1000.slice/session-4.scope", name: "nvim" }),
      proc(2, { kernel: true, name: "kswapd0" }),
    ];
    const owners = resolveOwners(processes, context());
    const keyOf = (pid: number) => owners.get(`${pid}:0`)!.owner.key;
    expect(keyOf(100)).toBe("daemon");
    expect(keyOf(101)).toBe("daemon");
    expect(keyOf(300)).toBe("conv:conv-a");
    expect(keyOf(301)).toBe("conv:conv-a");
    // The runner itself has no conversation in its environment; its child does, for the whole unit.
    expect(keyOf(400)).toBe("conv:conv-b");
    expect(keyOf(401)).toBe("conv:conv-b");
    expect(keyOf(500)).toBe("proc:nvim");
    expect(keyOf(2)).toBe("kernel");
  });

  test("macOS: descendants of a relay or a shell runner are its conversation's; apps by bundle", () => {
    const processes = [
      proc(200, { name: "bun relay.ts", executable: "/opt/homebrew/bin/bun" }),
      proc(201, { ppid: 200, name: "claude", executable: "/Users/x/.local/bin/claude" }),
      proc(202, { ppid: 201, name: "zsh", executable: "/bin/zsh" }),
      proc(600, { ppid: 100, name: "bun bash-runner.ts" }),
      proc(601, { ppid: 600, name: "make" }),
      proc(700, { name: "Google Chrome Helper", executable: "/Applications/Google Chrome.app/Contents/Frameworks/x/Google Chrome Helper" }),
    ];
    const owners = resolveOwners(processes, context({ daemonCgroup: null, shellRunners: [{ convId: "conv-b", pid: 600 }] }));
    const keyOf = (pid: number) => owners.get(`${pid}:0`)!.owner.key;
    expect(keyOf(201)).toBe("conv:conv-a");
    expect(keyOf(202)).toBe("conv:conv-a");
    expect(keyOf(601)).toBe("conv:conv-b");
    expect(keyOf(700)).toBe("app:Google Chrome");
  });
});

describe("buildBreakdown", () => {
  const machine = { cores: 4, totalMemoryBytes: 16 * 1024 ** 3, host: "whale", sampledAt: 1 };

  function reading(at: number, processes: RawProcess[], cgroups: Array<[string, number]> = []): ProcessReading {
    return { at, processes, cgroupCpuSeconds: new Map(cgroups) };
  }

  test("a first reading has memory but no CPU", () => {
    const breakdown = buildBreakdown(reading(0, [proc(500, { name: "nvim", memoryBytes: 1024 ** 3, cpuSeconds: 50 })]), null, context(), machine);
    expect(breakdown.groups).toEqual([{
      key: "proc:nvim", kind: "process", name: "nvim", cpuPercent: null, memoryBytes: 1024 ** 3, processCount: 1,
      processes: [{ pid: 500, name: "nvim", cpuPercent: null, memoryBytes: 1024 ** 3 }],
    }]);
    expect(breakdown.host).toBe("whale");
  });

  test("CPU is time since the last reading over the whole machine; a new process counts all its time", () => {
    const before = reading(10, [proc(500, { name: "nvim", cpuSeconds: 10 }), proc(501, { name: "cc", cpuSeconds: 3 })]);
    const after = reading(12, [
      proc(500, { name: "nvim", cpuSeconds: 12 }), // 2 s of 8 core-seconds: 25%
      proc(501, { name: "cc", cpuSeconds: 3 }),
      proc(502, { name: "cc", cpuSeconds: 4 }), // new: 4 s, 50%
    ]);
    const breakdown = buildBreakdown(after, before, context(), machine);
    expect(breakdown.groups.map(group => [group.name, group.cpuPercent, group.processCount])).toEqual([["cc", 50, 2], ["nvim", 25, 1]]);
    expect(breakdown.groups[0].processes.map(process => process.pid)).toEqual([502, 501]);
  });

  test("a group of whole cgroups uses their counters, which include processes gone since", () => {
    const unit = `${USER}/app.slice/exocortex-claude-706dbef557af468d.service`;
    const before = reading(0, [proc(300, { name: "claude", cgroup: unit, cpuSeconds: 1 })], [[unit, 100]]);
    const after = reading(1, [proc(300, { name: "claude", cgroup: unit, cpuSeconds: 1.2 })], [[unit, 103]]);
    const [group] = buildBreakdown(after, before, context(), machine).groups;
    expect(group.name).toBe("Resources breakdown");
    expect(group.cpuPercent).toBe(75);
    expect(group.processes[0].cpuPercent).toBe(5);
  });

  test("keeps the heaviest groups by CPU or memory share, sorted by CPU", () => {
    const processes = Array.from({ length: 70 }, (_, i) => proc(1000 + i, { name: `p${i}`, memoryBytes: (i + 1) * 1024 ** 2 }));
    processes.push(proc(5000, { name: "busy", cpuSeconds: 4, memoryBytes: 1024 }));
    const before = reading(0, processes.map(process => ({ ...process, cpuSeconds: 0 })));
    const breakdown = buildBreakdown(reading(1, processes), before, context(), machine);
    expect(breakdown.groups.length).toBe(60);
    expect(breakdown.omittedGroups).toBe(11);
    expect(breakdown.groups[0].name).toBe("busy");
    expect(breakdown.groups[1].name).toBe("p69");
  });
});

describe("readers", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  test("Linux: first CPU update includes work by exited children and samples only current cgroups", async () => {
    dir = mkdtempSync(join(tmpdir(), "rb-cpu-"));
    for (const pid of [41, 42, 43]) mkdirSync(join(dir, String(pid)));
    const probes: string[] = [];
    let at = 0;
    const reader = createLinuxReader({
      procDir: dir,
      cgroupDir: join(dir, "counters"),
      now: () => ++at,
      read: path => {
        if (path.endsWith("/cpu.stat")) {
          probes.push(path.split("/").slice(-2).join("/"));
          return `usage_usec ${at * 3_000_000}\n`;
        }
        const pid = Number(path.split("/").at(-2));
        if (pid === 43 && at > 1) return null;
        if (path.endsWith("/stat")) return `${pid} (cc) S 1 42 42 0 -1 0 0 0 0 0 ${at * 10} 0 0 0 20 0 1 0 777 0 256 0`;
        if (path.endsWith("/cgroup")) return `0::/${pid === 43 ? "gone" : "build"}.service\n`;
        return null;
      },
    });
    const sent: ResourcesBreakdownEvent[] = [];
    const watch = createResourcesBreakdownWatch({
      send: (_, event) => sent.push(event as ResourcesBreakdownEvent),
      conversationTitle: () => "",
      relays: () => [],
      shellRunners: () => [],
      createReader: () => reader,
      cores: () => 4,
      totalMemoryBytes: () => 2 ** 30,
      host: () => "fixture",
      daemonCgroup: () => null,
    });
    const client = { socket: { destroyed: false } } as never;
    try {
      watch.handle(client, { watch: true });
      await watch.settled();
      watch.handle(client, { watch: true });
      await watch.settled();
      expect(sent[1].breakdown.groups[0]).toMatchObject({ name: "build", processCount: 2, cpuPercent: 75, memoryBytes: 2 * 256 * 4096 });
      expect(sent[1].breakdown.groups[0].processes.map(p => p.cpuPercent)).toEqual([2.5, 2.5]);
      expect(probes.sort()).toEqual(["build.service/cpu.stat", "build.service/cpu.stat", "gone.service/cpu.stat"]);
      probes.length = 0;
      await reader.read(new Set());
      expect(probes).toEqual([]);
    } finally {
      watch.dispose();
    }
  });

  test("Linux: exec refreshes the process label and owner without resetting its CPU clock", async () => {
    dir = mkdtempSync(join(tmpdir(), "rb-exec-"));
    mkdirSync(join(dir, "42"));
    let at = 0;
    const metadata: string[] = [];
    const reader = createLinuxReader({
      procDir: dir,
      now: () => ++at,
      read: path => {
        if (path.endsWith("/stat")) return `42 (${at === 1 ? "sh" : "bun"}) S 1 42 42 0 -1 0 0 0 0 0 ${500 + 20 * at} 0 0 0 20 0 1 0 777 0 256 0`;
        metadata.push(path.split("/").at(-1)!);
        if (path.endsWith("/cgroup")) return at === 1 ? "0::/session-4.scope" : "0::/exocortex-bash-4-worker.service";
        if (path.endsWith("/cmdline")) return "bun\0worker.ts\0";
        if (path.endsWith("/environ")) return "EXOCORTEX_PARENT_CONV_ID=conv-a\0";
        return null;
      },
    });
    const before = await reader.read(new Set());
    const after = await reader.read(new Set());
    await reader.read(new Set());
    const result = buildBreakdown(after, before, context(), { cores: 2, totalMemoryBytes: 2 ** 30, host: "test", sampledAt: 2 });
    expect(result.groups[0]).toMatchObject({ key: "conv:conv-a", cpuPercent: 10, memoryBytes: 256 * 4096 });
    expect(result.groups[0].processes[0].name).toBe("bun worker.ts");
    expect(metadata).toEqual(["cgroup", "cgroup", "cmdline", "environ"]);
  });

  test("Linux: /proc and cgroup counters; cgroups and names read once per process", async () => {
    dir = mkdtempSync(join(tmpdir(), "rb-proc-"));
    const proc = join(dir, "proc");
    const unit = `${USER}/app.slice/exocortex-bash-1-x.service`;
    const write = (path: string, text: string) => {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text);
    };
    write(join(proc, "42", "stat"), "42 (bun) S 1 42 42 0 -1 0 0 0 0 0 150 50 0 0 20 0 1 0 777 0 256 0");
    write(join(proc, "42", "cgroup"), `0::${unit}\n`);
    write(join(proc, "42", "cmdline"), "bun\0/x/bash-runner.ts\0");
    write(join(proc, "42", "environ"), "HOME=/h\0EXOCORTEX_PARENT_CONV_ID=conv-z\0SECRET=s\0");
    write(join(proc, "2", "stat"), "2 (kthreadd) S 0 0 0 0 -1 2129984 0 0 0 0 10 0 0 0 20 0 1 0 3 0 0 0");
    write(join(proc, "self"), "");
    write(join(dir, "cg", unit, "cpu.stat"), "usage_usec 2500000\nuser_usec 1\n");
    const reads: string[] = [];
    const reader = createLinuxReader({
      procDir: proc,
      cgroupDir: join(dir, "cg"),
      read: (path) => {
        reads.push(path);
        try {
          return require("fs").readFileSync(path, "latin1") as string;
        } catch {
          return null;
        }
      },
      now: () => 5,
    });
    const first = await reader.read(new Set([unit]));
    expect(first.processes.find(p => p.pid === 42)).toEqual({
      pid: 42, ppid: 1, key: "42:777", name: "bun bash-runner.ts", cpuSeconds: 2, memoryBytes: 256 * 4096, cgroup: unit, envConvId: "conv-z",
    });
    expect(first.processes.find(p => p.pid === 2)?.kernel).toBe(true);
    expect(first.cgroupCpuSeconds.get(unit)).toBe(2.5);
    reads.length = 0;
    await reader.read(new Set());
    expect(reads.filter(path => /cgroup$|cmdline$|environ$/.test(path))).toEqual([]);
  });

  test.skipIf(process.platform !== "linux")("parallel Bun workers show their suite directory", async () => {
    dir = mkdtempSync(join(tmpdir(), "rb-worker-"));
    mkdirSync(join(dir, "53"));
    writeFileSync(join(dir, "53/stat"), "53 (bun) S 1 42 42 0 -1 0 0 0 0 0 150 50 0 0 20 0 1 0 777 0 256 0");
    writeFileSync(join(dir, "53/cmdline"), "bun\0test\0--test-worker\0--isolate\0");
    symlinkSync("/workspace/tui", join(dir, "53/cwd"));
    const reading = await createLinuxReader({ procDir: dir }).read(new Set());
    expect(reading.processes[0]?.name).toBe("bun test tui");
  });

  test("macOS: ps once, and again only for interpreters' scripts", async () => {
    const calls: string[][] = [];
    const reader = createMacReader({
      ps: async (args) => {
        calls.push(args);
        if (args[0] === "-axww") return "  10   1   0:02.00  2048 /opt/homebrew/bin/bun\n  11   1   0:00.10  1024 /usr/bin/vim\n";
        return "   10 /opt/homebrew/bin/bun /Users/x/exocortex/daemon/src/providers/anthropic/relay.ts /tmp/s.json\n";
      },
      now: () => 1,
    });
    const reading = await reader.read(new Set());
    expect(reading.processes.map(p => [p.pid, p.name, p.cpuSeconds, p.memoryBytes])).toEqual([[10, "bun relay.ts", 2, 2048 * 1024], [11, "vim", 0.1, 1024 * 1024]]);
    expect(calls[1]).toEqual(["-ww", "-o", "pid=,args=", "-p", "10"]);
    await reader.read(new Set());
    expect(calls.length).toBe(3);
  });

  test("relay records name their conversation and pid", async () => {
    dir = mkdtempSync(join(tmpdir(), "rb-relays-"));
    writeFileSync(join(dir, "abc123.json"), JSON.stringify({ version: 1, convId: "conv-a", pid: 77, socketPath: "/s", createdAt: 1 }));
    writeFileSync(join(dir, "abc123.start.json"), "{}");
    writeFileSync(join(dir, "broken.json"), "{");
    expect(await readRelayRecords(dir)).toEqual([{ id: "abc123", convId: "conv-a", pid: 77 }]);
    expect(await readRelayRecords(join(dir, "missing"))).toEqual([]);
  });
});

describe("watch", () => {
  afterEach(() => setResourcesBreakdownTimingForTest());

  function fakeClient(id: string) {
    return { id, socket: { destroyed: false } } as never as Parameters<ReturnType<typeof createResourcesBreakdownWatch>["remove"]>[0];
  }

  async function until(condition: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  }

  function controlledWatch(relays: () => OwnerContext["relays"] | Promise<OwnerContext["relays"]> = () => []) {
    const reads: ReturnType<typeof Promise.withResolvers<ProcessReading>>[] = [];
    const sent: Array<{ client: unknown; event: ResourcesBreakdownEvent }> = [];
    const watch = createResourcesBreakdownWatch({
      send: (client, event) => sent.push({ client, event: event as ResourcesBreakdownEvent }),
      conversationTitle: () => "",
      relays,
      shellRunners: () => [],
      createReader: () => ({
        read: () => {
          const read = Promise.withResolvers<ProcessReading>();
          reads.push(read);
          return read.promise;
        },
      }),
      cores: () => 2,
      totalMemoryBytes: () => 1024,
      host: () => "fixture",
      daemonCgroup: () => null,
    });
    function finish(index: number) {
      const at = index + 1;
      reads[index].resolve({ at, processes: [proc(9, { cpuSeconds: at, memoryBytes: at * 64 })], cgroupCpuSeconds: new Map() });
    }
    return { watch, reads, sent, finish };
  }

  test("slow relay lookup never starts a process scan after cancellation", async () => {
    const pending = Promise.withResolvers<OwnerContext["relays"]>();
    const { watch, reads, sent } = controlledWatch(() => pending.promise);
    try {
      const client = fakeClient("a");
      watch.handle(client, { watch: true });
      watch.remove(client);
      pending.resolve([]);
      expect(reads).toHaveLength(0);
      await watch.settled();
      expect(reads).toHaveLength(0);
      expect(sent).toHaveLength(0);
    } finally {
      watch.dispose();
    }
  });

  test("slow probe answers overlapping requests together and forgets canceled requests", async () => {
    const { watch, reads, sent, finish } = controlledWatch();
    try {
      const a = fakeClient("a"), b = fakeClient("b");
      watch.handle(a, { watch: true, reqId: "prefetch" });
      watch.handle(b, { watch: true, reqId: "old" });
      watch.remove(b);
      watch.handle(b, { watch: true, reqId: "new" });
      watch.handle(a, { watch: true, reqId: "panel" });
      finish(0);
      await watch.settled();
      expect(reads).toHaveLength(1);
      expect(sent.map(({ client, event }) => [client, event.reqId])).toEqual([[a, "prefetch"], [a, "panel"], [b, "new"]]);
      expect(sent.every(({ event }) => event.breakdown === sent[0].event.breakdown)).toBe(true);
    } finally {
      watch.dispose();
    }
  });

  test("slow probe on the timer is shared with a joining watcher without racing the CPU baseline", async () => {
    setResourcesBreakdownTimingForTest({ intervalMs: 5_000, firstCpuMs: 1 });
    const { watch, reads, sent, finish } = controlledWatch();
    try {
      watch.handle(fakeClient("a"), { watch: true, reqId: "first" });
      finish(0);
      await until(() => reads.length >= 2, "scheduled probe");
      watch.handle(fakeClient("b"), { watch: true, reqId: "join" });
      expect(reads).toHaveLength(2);
      finish(1);
      await watch.settled();
      expect(sent.map(({ event }) => [event.reqId, event.breakdown.groups[0].cpuPercent])).toEqual([
        ["first", null], [undefined, 50], ["join", 50],
      ]);
    } finally {
      watch.dispose();
    }
  });

  test("slow probe across close and reopen discards stale results before one fresh read", async () => {
    const { watch, reads, sent, finish } = controlledWatch();
    try {
      const client = fakeClient("a");
      for (let i = 0; i < 5; i++) {
        watch.handle(client, { watch: true, reqId: String(i) });
        if (i < 4) watch.handle(client, { watch: false });
      }
      expect(reads).toHaveLength(1);
      finish(0);
      await until(() => reads.length >= 2, "fresh probe");
      expect(sent).toHaveLength(0);
      finish(1);
      await watch.settled();
      expect(reads).toHaveLength(2);
      expect(sent.map(({ event }) => event.reqId)).toEqual(["4"]);
      expect(sent[0].event.breakdown.groups[0]).toMatchObject({ cpuPercent: null, memoryBytes: 128 });
    } finally {
      watch.dispose();
    }
  });

  test("slow probe retry answers the original requests after a transient failure", async () => {
    setResourcesBreakdownTimingForTest({ intervalMs: 1, firstCpuMs: 5_000 });
    const { watch, reads, sent, finish } = controlledWatch();
    try {
      const clients = Array.from({ length: 8 }, (_, i) => fakeClient(String(i)));
      for (const [i, client] of clients.entries()) watch.handle(client, { watch: true, reqId: String(i) });
      reads[0].reject(new Error("fixture unavailable"));
      await until(() => reads.length >= 2, "retry probe");
      finish(1);
      await watch.settled();
      expect(reads).toHaveLength(2);
      expect(sent.map(({ event }) => event.reqId)).toEqual(clients.map((_, i) => String(i)));
    } finally {
      watch.dispose();
    }
  });

  test("slow probe failure drops disconnected clients even without a successful reading", async () => {
    const { watch, reads } = controlledWatch();
    try {
      const client = fakeClient("a");
      watch.handle(client, { watch: true });
      Object.assign(client.socket, { destroyed: true });
      reads[0].reject(new Error("fixture unavailable"));
      await watch.settled();
      expect(watch.watcherCount()).toBe(0);
      expect(watch.sampling()).toBe(false);
    } finally {
      watch.dispose();
    }
  });

  test("reads only while watched: an answer at once, CPU soon after, nothing once it stops", async () => {
    setResourcesBreakdownTimingForTest({ intervalMs: 20, firstCpuMs: 5 });
    const sent: Array<{ client: unknown; event: Event }> = [];
    let reads = 0;
    let at = 0;
    const watch = createResourcesBreakdownWatch({
      send: (client, event) => sent.push({ client, event }),
      conversationTitle: () => "",
      relays: () => [],
      shellRunners: () => [],
      createReader: () => ({
        read: async () => {
          reads++;
          at += 1;
          return { at, processes: [proc(9, { name: "nvim", cpuSeconds: at, memoryBytes: 64 })], cgroupCpuSeconds: new Map() };
        },
      }),
      cores: () => 1,
      totalMemoryBytes: () => 1024,
      host: () => "whale",
      daemonCgroup: () => null,
    });
    const client = fakeClient("tui");
    expect(watch.sampling()).toBe(false);
    watch.handle(client, { reqId: "r1", watch: true });
    await until(() => sent.length >= 2, "the first CPU reading");
    const [first, second] = sent.map(entry => entry.event as ResourcesBreakdownEvent);
    expect(first.reqId).toBe("r1");
    expect(first.breakdown.groups[0].cpuPercent).toBeNull();
    expect(second.reqId).toBeUndefined();
    expect(second.breakdown.groups[0].cpuPercent).toBe(100);
    watch.handle(client, { watch: false });
    expect(watch.sampling()).toBe(false);
    await watch.settled();
    const count = reads;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(reads).toBe(count);
  });

  test("a second watcher is answered at once; a closed client stops it", async () => {
    setResourcesBreakdownTimingForTest({ intervalMs: 5_000, firstCpuMs: 5_000 });
    const sent: Array<{ client: unknown; event: ResourcesBreakdownEvent }> = [];
    const watch = createResourcesBreakdownWatch({
      send: (client, event) => sent.push({ client, event: event as ResourcesBreakdownEvent }),
      conversationTitle: () => "",
      relays: () => [],
      shellRunners: () => [],
      createReader: () => ({ read: async () => ({ at: 0, processes: [], cgroupCpuSeconds: new Map() }) }),
      cores: () => 1,
      totalMemoryBytes: () => 1024,
      host: () => "whale",
      daemonCgroup: () => null,
    });
    const a = fakeClient("a");
    const b = fakeClient("b");
    watch.handle(a, { reqId: "ra", watch: true });
    await until(() => sent.length === 1, "a's answer");
    watch.handle(b, { reqId: "rb", watch: true });
    await until(() => sent.some(entry => entry.client === b && entry.event.reqId === "rb"), "b's answer");
    watch.remove(a);
    expect(watch.sampling()).toBe(true);
    watch.remove(b);
    expect(watch.sampling()).toBe(false);
    expect(watch.watcherCount()).toBe(0);
    watch.dispose();
  });

  test.skipIf(process.platform !== "linux")("/proc is read in the command worker, and read again after the worker was lost", async () => {
    setResourcesBreakdownTimingForTest({ intervalMs: 5, firstCpuMs: 5 });
    const sent: ResourcesBreakdownEvent[] = [];
    const watch = createResourcesBreakdownWatch({
      send: (_client, event) => { sent.push(event as ResourcesBreakdownEvent); },
      conversationTitle: () => "",
      relays: () => [],
      shellRunners: () => [],
    });
    startCommandWorker();
    try {
      watch.handle(fakeClient("tui"), { watch: true });
      const first = watch.settled();
      // Read on this thread, it would be sent nevertheless.
      stopCommandWorker();
      await first;
      expect(sent).toHaveLength(0);
      startCommandWorker();
      await until(() => sent.length >= 2, "a reading with CPU");
      const mine = sent.at(-1)!.breakdown.groups.flatMap(group => group.processes);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every(entry => entry.cpuPercent !== null)).toBe(true);
    } finally {
      watch.dispose();
      stopCommandWorker();
    }
  });
});
