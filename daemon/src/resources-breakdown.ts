/**
 * The resources block's breakdown: what is using this machine's CPU and RAM,
 * grouped by owner, for clients that watch it (`resources_breakdown`). Nothing
 * is read while no client watches.
 *
 * Each process goes to the first owner that claims it:
 * 1. Linux: its systemd unit (the deepest .service or .scope in
 *    /proc/<pid>/cgroup). A Claude Code relay's unit
 *    (exocortex-claude-<id>.service, whose record names the conversation) and
 *    a shell tool's (exocortex-bash-…, registered by shell-runner.ts) are that
 *    conversation's; in Codex's scope (exocortex-codex-…, one server for all its
 *    conversations) a command goes by the thread in its environment and the
 *    rest is "Codex"; the daemon's own unit is the daemon; a dwm-cli nested X
 *    environment's three units are one group; other units by a readable name.
 *    Login sessions, init.scope, anonymous systemd-run units (run-…) and the
 *    root fall through.
 * 2. Its ancestry: a descendant of a relay, a shell runner or the daemon
 *    (macOS, and Linux without systemd).
 * 3. macOS: the outermost .app bundle in its executable's path.
 * 4. Its name.
 *
 * CPU is each process's CPU time since the previous reading, as a share of
 * the whole machine (all cores), so the groups add up to the block's CPU
 * figure. A process that appeared since then counts all of its time. On Linux
 * a group drawn from whole cgroups uses the cgroups' own CPU counters, which
 * include processes that came and went between readings. Memory is resident
 * memory (RSS) summed over the group.
 *
 * Linux reads /proc/<pid>/stat each time (its cgroup and command line once
 * per process); macOS runs `ps` (twice when interpreters need their script).
 */

import { runCommand } from "./commands";
import { execFile } from "child_process";
import { readdirSync, readFileSync } from "fs";
import { cpus, hostname, totalmem } from "os";
import { basename, join } from "path";
import type { Event, ResourceGroup, ResourceProcess, ResourcesBreakdown } from "./protocol";
import type { ConnectedClient } from "./server";
import { log } from "./log";

const PUSH_INTERVAL_MS = 2_000;
/** The first reading with CPU follows the instant one this soon. */
const FIRST_CPU_MS = 500;
const MAX_GROUPS = 60;
const MAX_PROCESSES = 8;

let timing = { intervalMs: PUSH_INTERVAL_MS, firstCpuMs: FIRST_CPU_MS };

/** Shrink the watch's waits in tests; call with no argument to restore them. */
export function setResourcesBreakdownTimingForTest(next?: { intervalMs: number; firstCpuMs: number }): void {
  timing = next ?? { intervalMs: PUSH_INTERVAL_MS, firstCpuMs: FIRST_CPU_MS };
}

// ── Readings ─────────────────────────────────────────────────────────

/** One process as read from the system. */
export interface RawProcess {
  pid: number;
  ppid: number;
  /** Unique for the process's lifetime (pid reuse gets a new key). */
  key: string;
  /** Shown name: "nvim", "bun relay.ts". */
  name: string;
  /** Cumulative CPU time in seconds. */
  cpuSeconds: number;
  memoryBytes: number;
  /** Linux cgroup path ("/user.slice/…/app.slice/pmd.service"), or null. */
  cgroup: string | null;
  /** macOS: the executable's path, for its .app bundle. */
  executable?: string;
  /** Linux, in Codex's scope: the CODEX_THREAD_ID of a command it runs. */
  codexThreadId?: string;
  /** Linux, in an Exocortex shell unit: EXOCORTEX_PARENT_CONV_ID from its environment. */
  envConvId?: string;
  kernel?: boolean;
}

export interface ProcessReading {
  processes: RawProcess[];
  /** Cumulative CPU seconds of cgroups (Linux), by path. */
  cgroupCpuSeconds: Map<string, number>;
  /** Monotonic seconds when read. */
  at: number;
}

export interface ProcessReader {
  read(cgroups: ReadonlySet<string>): Promise<ProcessReading>;
}

const INTERPRETERS = /^(bun|node|deno|python[\d.]*|ruby|perl|uv)$/;
/** Script names that say little alone: shown with their directory. */
const GENERIC_SCRIPTS = /^(main|index|cli|app|server|run|__main__)\.[a-z]+$/;
const PLAIN_DIRS = new Set(["src", "dist", "bin", "lib", "build", "out", "scripts"]);

/** "bun relay.ts" from an interpreter's argv; the interpreter's own name without a script. */
export function interpreterLabel(command: string, argv: readonly string[]): string {
  let script: string | null = null;
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "-m" && argv[i + 1]) {
      script = argv[i + 1];
      break;
    }
    if (arg.startsWith("-")) continue;
    if (i === 1 && (arg === "run" || arg === "x" || arg === "exec")) continue;
    script = arg;
    break;
  }
  if (!script) return command;
  const parts = script.split("/").filter(Boolean);
  let label = parts.at(-1) ?? script;
  if (GENERIC_SCRIPTS.test(label)) {
    const dir = parts.slice(0, -1).reverse().find(part => !PLAIN_DIRS.has(part));
    if (dir) label = `${dir}/${label}`;
  }
  return `${command} ${label}`;
}

/** Fields of /proc/<pid>/stat after the command name. */
export function parseProcStat(text: string): { comm: string; ppid: number; flags: number; ticks: number; start: string; rssPages: number } | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const rest = text.slice(close + 2).split(" ");
  // rest[0] is field 3 (state): field n is rest[n - 3].
  const ppid = Number(rest[1]);
  const flags = Number(rest[6]);
  const ticks = Number(rest[11]) + Number(rest[12]);
  const rssPages = Number(rest[21]);
  if (!Number.isFinite(ppid) || !Number.isFinite(ticks) || !Number.isFinite(rssPages)) return null;
  return { comm: text.slice(open + 1, close), ppid, flags, ticks, start: rest[19] ?? "", rssPages };
}

/** usage_usec of a cgroup's cpu.stat, in seconds. */
export function parseCgroupCpuStat(text: string): number | null {
  const match = /^usage_usec (\d+)$/m.exec(text);
  return match ? Number(match[1]) / 1e6 : null;
}

const PF_KTHREAD = 0x00200000;

export interface LinuxReaderOptions {
  procDir?: string;
  cgroupDir?: string;
  read?: (path: string) => string | null;
  ticksPerSecond?: number;
  pageSize?: number;
  now?: () => number;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return null;
  }
}

export function createLinuxReader(options: LinuxReaderOptions = {}): ProcessReader {
  const procDir = options.procDir ?? "/proc";
  const cgroupDir = options.cgroupDir ?? "/sys/fs/cgroup";
  const read = options.read ?? readText;
  const hz = options.ticksPerSecond ?? 100;
  const pageSize = options.pageSize ?? 4096;
  const now = options.now ?? (() => performance.now() / 1000);
  /** Cgroup and name never change for a process: read once. */
  let known = new Map<string, Pick<RawProcess, "cgroup" | "name" | "envConvId" | "codexThreadId">>();
  return {
    async read(cgroups) {
      const at = now();
      const processes: RawProcess[] = [];
      const seen: typeof known = new Map();
      let names: string[];
      try {
        names = readdirSync(procDir);
      } catch {
        names = [];
      }
      for (const name of names) {
        const first = name.charCodeAt(0);
        if (first < 48 || first > 57) continue;
        const stat = parseProcStat(read(join(procDir, name, "stat")) ?? "");
        if (!stat) continue;
        const pid = Number(name);
        const key = `${pid}:${stat.start}`;
        const kernel = (stat.flags & PF_KTHREAD) !== 0;
        let info = known.get(key);
        if (!info) {
          const cgroupLine = kernel ? null : read(join(procDir, name, "cgroup"));
          const cgroup = cgroupLine ? /^0::(.*)$/m.exec(cgroupLine)?.[1]?.trim() ?? null : null;
          let label = stat.comm;
          if (!kernel && INTERPRETERS.test(stat.comm)) {
            const argv = (read(join(procDir, name, "cmdline")) ?? "").split("\0");
            label = interpreterLabel(stat.comm, argv);
          }
          // A shell command a previous daemon started is not in its registry: the
          // conversation is in the command's environment (only that one variable is kept).
          let envConvId: string | undefined;
          if (cgroup && /\/exocortex-bash-[^/]*\.service$/.test(cgroup)) {
            const environ = read(join(procDir, name, "environ")) ?? "";
            envConvId = /(?:^|\0)EXOCORTEX_PARENT_CONV_ID=([^\0]+)/.exec(environ)?.[1];
          }
          let codexThreadId: string | undefined;
          if (cgroup && CODEX_SCOPE.test(cgroup)) {
            codexThreadId = /(?:^|\0)CODEX_THREAD_ID=([^\0]+)/.exec(read(join(procDir, name, "environ")) ?? "")?.[1];
          }
          info = { cgroup, name: label, ...(envConvId ? { envConvId } : {}), ...(codexThreadId ? { codexThreadId } : {}) };
        }
        seen.set(key, info);
        processes.push({
          pid,
          ppid: stat.ppid,
          key,
          name: info.name,
          cpuSeconds: stat.ticks / hz,
          memoryBytes: kernel ? 0 : stat.rssPages * pageSize,
          cgroup: info.cgroup,
          ...(info.envConvId ? { envConvId: info.envConvId } : {}),
          ...(info.codexThreadId ? { codexThreadId: info.codexThreadId } : {}),
          ...(kernel ? { kernel: true } : {}),
        });
      }
      known = seen;
      const cgroupCpuSeconds = new Map<string, number>();
      for (const path of cgroups) {
        const usage = parseCgroupCpuStat(read(join(cgroupDir, path, "cpu.stat")) ?? "");
        if (usage !== null) cgroupCpuSeconds.set(path, usage);
      }
      return { processes, cgroupCpuSeconds, at };
    },
  };
}

/** ps's cumulative CPU time: "1:02.50", "12:01:02.50", "2-01:02:03.50". */
export function parsePsTime(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds);
}

/** Rows of `ps -axww -o pid=,ppid=,time=,rss=,comm=`. */
export function parsePsRows(text: string): Array<{ pid: number; ppid: number; cpuSeconds: number; rssKiB: number; executable: string }> {
  const rows: Array<{ pid: number; ppid: number; cpuSeconds: number; rssKiB: number; executable: string }> = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const cpuSeconds = parsePsTime(match[3]);
    if (cpuSeconds === null) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), cpuSeconds, rssKiB: Number(match[4]), executable: match[5].trim() });
  }
  return rows;
}

async function runPs(args: string[]): Promise<string> {
  const { stdout, stderr, exitCode } = await runCommand(["ps", ...args], { timeoutMs: 10_000 });
  if (exitCode !== 0) throw new Error(`ps failed: ${stderr.toString().trim() || `exit ${exitCode}`}`);
  return stdout.toString();
}

export function createMacReader(options: { ps?: (args: string[]) => Promise<string>; now?: () => number } = {}): ProcessReader {
  const ps = options.ps ?? runPs;
  const now = options.now ?? (() => performance.now() / 1000);
  let labels = new Map<string, string>();
  return {
    async read() {
      const at = now();
      const rows = parsePsRows(await ps(["-axww", "-o", "pid=,ppid=,time=,rss=,comm="]));
      const nextLabels = new Map<string, string>();
      const keyOf = (row: { pid: number; executable: string }) => `${row.pid}:${row.executable}`;
      const unlabelled = rows.filter(row => INTERPRETERS.test(basename(row.executable)) && !labels.has(keyOf(row)));
      if (unlabelled.length > 0) {
        try {
          const text = await ps(["-ww", "-o", "pid=,args=", "-p", unlabelled.map(row => row.pid).join(",")]);
          const byPid = new Map<number, string>();
          for (const line of text.split("\n")) {
            const match = /^\s*(\d+)\s+(.*)$/.exec(line);
            if (match) byPid.set(Number(match[1]), match[2]);
          }
          for (const row of unlabelled) {
            const args = byPid.get(row.pid);
            // Arguments with spaces can't be told apart here; the script is rarely one of them.
            if (args) labels.set(keyOf(row), interpreterLabel(basename(row.executable), args.split(/\s+/)));
          }
        } catch {
          // Interpreters keep their own name.
        }
      }
      const processes = rows.map((row): RawProcess => {
        const key = keyOf(row);
        const name = labels.get(key) ?? basename(row.executable);
        nextLabels.set(key, name);
        return { pid: row.pid, ppid: row.ppid, key, name, cpuSeconds: row.cpuSeconds, memoryBytes: row.rssKiB * 1024, cgroup: null, executable: row.executable };
      });
      labels = nextLabels;
      return { processes, cgroupCpuSeconds: new Map(), at };
    },
  };
}

// ── Owners ───────────────────────────────────────────────────────────

/** Who a process belongs to. */
export interface Owner {
  key: string;
  kind: ResourceGroup["kind"];
  name: string;
  convId?: string;
}

/** What the daemon knows about the processes it started. */
export interface OwnerContext {
  /** The daemon's own pid and (Linux) its cgroup. */
  daemonPid: number;
  daemonCgroup: string | null;
  /** Claude Code relays: unit id → conversation, and their pids. */
  relays: ReadonlyArray<{ id: string; convId: string; pid: number }>;
  /** Shell tool runners: by unit name, or by pid. */
  shellRunners: ReadonlyArray<{ convId: string; unit?: string; pid?: number }>;
  /** The conversation a Codex thread belongs to, when known. */
  codexConversation?: (threadId: string) => string | undefined;
  /** A conversation's title; empty when unknown. */
  conversationTitle: (convId: string) => string;
}

function conversationOwner(convId: string, context: OwnerContext): Owner {
  const title = context.conversationTitle(convId).trim();
  return { key: `conv:${convId}`, kind: "conversation", name: title || convId, convId };
}

/** outsideDaemonUnit() names it (tools/shell-runner.ts). */
const CODEX_SCOPE = /\/exocortex-codex-[0-9a-f]+\.scope$/;
const CODEX_OWNER: Owner = { key: "unit:codex", kind: "unit", name: "Codex" };
const DAEMON_OWNER: Owner = { key: "daemon", kind: "daemon", name: "Exocortex daemon" };

/** The deepest .service or .scope of a cgroup path. */
export function unitOfCgroup(path: string): string | null {
  const parts = path.split("/");
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/\.(service|scope)$/.test(parts[i])) return parts[i];
  }
  return null;
}

/** A unit as a group, or null for units that say nothing about who runs what (login sessions, init, the user manager). */
export function unitOwner(unit: string, context: OwnerContext, envConvId?: string): Owner | null {
  let match = /^exocortex-claude-([0-9a-f]+)\.service$/.exec(unit);
  if (match) {
    const relay = context.relays.find(entry => entry.id === match![1]);
    return relay ? conversationOwner(relay.convId, context) : { key: `unit:${unit}`, kind: "unit", name: "Claude Code" };
  }
  if (/^exocortex-bash-\d+-.+\.service$/.test(unit)) {
    const convId = context.shellRunners.find(entry => entry.unit === unit)?.convId ?? envConvId;
    return convId ? conversationOwner(convId, context) : { key: "unit:exocortex-bash", kind: "unit", name: "Exocortex commands" };
  }
  match = /^exo-xenv-(.+)-(?:dwm|watcher|xephyr)-[0-9a-f]{8}\.service$/.exec(unit);
  if (match) return { key: `xenv:${match[1]}`, kind: "unit", name: `xenv ${match[1]}` };
  if (unit === "exocortex-daemon.service") return DAEMON_OWNER;
  if (/^exocortex-helper-[0-9a-f]+\.scope$/.test(unit)) return { key: "unit:exocortex-helper", kind: "unit", name: "Helper requests" };
  // Login sessions, init, the user manager and anonymous `systemd-run` units say nothing about who runs what.
  if (/^(session-[^.]+|init|user@\d+|user-runtime-dir@\d+|run-[a-z0-9-]+)\.(scope|service)$/.test(unit)) return null;
  // app-org.chromium.Chromium-3830042.scope, app-gnome-firefox-1234.scope
  match = /^app-(?:[^-]+-)?(.+?)(?:@[^.]*)?-\d+\.scope$/.exec(unit) ?? /^app-(.+?)(?:@[^.]*)?\.(?:service|scope)$/.exec(unit);
  if (match) {
    const name = match[1].split(".").at(-1) || match[1];
    return { key: `unit:app-${name}`, kind: "unit", name };
  }
  // run-u123.service, vimbrowser-restart-1795487795.service, podman-pause-0979e242.scope
  const base = unit.replace(/\.(service|scope)$/, "").replace(/@$/, "");
  const readable = base.replace(/-(?:\d{5,}|[0-9a-f]{8,})$/, "");
  return { key: `unit:${readable}`, kind: "unit", name: readable };
}

/** The outermost "Name.app" in a macOS executable's path. */
export function appBundleName(executable: string): string | null {
  const match = /\/([^/]+)\.app\//.exec(executable);
  return match ? match[1] : null;
}

/** Every process's owner, by the rules in this file's header. */
export function resolveOwners(processes: readonly RawProcess[], context: OwnerContext): Map<string, { owner: Owner; viaCgroup: string | null }> {
  const byPid = new Map(processes.map(process => [process.pid, process]));
  const roots = new Map<number, Owner>();
  roots.set(context.daemonPid, DAEMON_OWNER);
  for (const relay of context.relays) roots.set(relay.pid, conversationOwner(relay.convId, context));
  for (const runner of context.shellRunners) if (runner.pid) roots.set(runner.pid, conversationOwner(runner.convId, context));
  const unitOwners = new Map<string, Owner | null>();
  const cgroupConvIds = new Map<string, string>();
  for (const process of processes) if (process.cgroup && process.envConvId) cgroupConvIds.set(process.cgroup, process.envConvId);
  const ancestryMemo = new Map<number, Owner | null>();

  const ancestryOwner = (pid: number): Owner | null => {
    const chain: number[] = [];
    let current: number | undefined = pid;
    let found: Owner | null = null;
    for (let depth = 0; current !== undefined && current > 1 && depth < 64; depth++) {
      if (ancestryMemo.has(current)) {
        found = ancestryMemo.get(current) ?? null;
        break;
      }
      chain.push(current);
      const root = roots.get(current);
      if (root) {
        found = root;
        break;
      }
      current = byPid.get(current)?.ppid;
    }
    for (const entry of chain) ancestryMemo.set(entry, found);
    return found;
  };

  const owners = new Map<string, { owner: Owner; viaCgroup: string | null }>();
  for (const process of processes) {
    if (process.kernel) {
      owners.set(process.key, { owner: { key: "kernel", kind: "kernel", name: "kernel" }, viaCgroup: null });
      continue;
    }
    if (process.cgroup && CODEX_SCOPE.test(process.cgroup)) {
      // Counted process by process: the scope's CPU counter covers several owners.
      const convId = process.codexThreadId && context.codexConversation?.(process.codexThreadId);
      owners.set(process.key, { owner: convId ? conversationOwner(convId, context) : CODEX_OWNER, viaCgroup: null });
      continue;
    }
    if (process.cgroup) {
      const unit = unitOfCgroup(process.cgroup);
      if (unit) {
        if (!unitOwners.has(process.cgroup)) {
          const owner = unitOwner(unit, context, cgroupConvIds.get(process.cgroup));
          // The daemon's own unit, unless it is a conversation's (a test daemon started from a turn)
          // or says nothing (a daemon started in a login session: its children go by ancestry).
          unitOwners.set(process.cgroup, owner && owner.kind !== "conversation" && process.cgroup === context.daemonCgroup ? DAEMON_OWNER : owner);
        }
        const owner = unitOwners.get(process.cgroup);
        if (owner) {
          owners.set(process.key, { owner, viaCgroup: process.cgroup });
          continue;
        }
      }
    }
    const ancestor = ancestryOwner(process.pid);
    if (ancestor) {
      owners.set(process.key, { owner: ancestor, viaCgroup: null });
      continue;
    }
    const app = process.executable ? appBundleName(process.executable) : null;
    if (app) {
      owners.set(process.key, { owner: { key: `app:${app}`, kind: "app", name: app }, viaCgroup: null });
      continue;
    }
    const name = process.name.split(" ")[0] || process.name;
    owners.set(process.key, { owner: { key: `proc:${name}`, kind: "process", name }, viaCgroup: null });
  }
  return owners;
}

// ── Grouping ─────────────────────────────────────────────────────────

const round1 = (value: number) => Math.round(value * 10) / 10;

/**
 * The breakdown of `reading`, with CPU measured against `previous` (null: a
 * first reading, CPU null throughout).
 */
export function buildBreakdown(
  reading: ProcessReading,
  previous: ProcessReading | null,
  context: OwnerContext,
  machine: { cores: number; totalMemoryBytes: number; host: string; sampledAt: number },
): ResourcesBreakdown {
  const owners = resolveOwners(reading.processes, context);
  const elapsed = previous ? reading.at - previous.at : 0;
  const capacity = elapsed > 0 ? elapsed * Math.max(1, machine.cores) : 0;
  const previousCpu = new Map(previous?.processes.map(process => [process.key, process.cpuSeconds]) ?? []);
  const percentOf = (seconds: number) => Math.max(0, (seconds / capacity) * 100);

  interface Building {
    owner: Owner;
    memoryBytes: number;
    processes: ResourceProcess[];
    /** CPU seconds of processes counted one by one. */
    loose: number;
    cgroups: Set<string>;
  }
  const groups = new Map<string, Building>();
  /** Per-process CPU seconds summed by cgroup, for cgroups without a counter. */
  const cgroupProcessSeconds = new Map<string, number>();
  for (const process of reading.processes) {
    const { owner, viaCgroup } = owners.get(process.key)!;
    let seconds: number | null = null;
    if (capacity > 0) {
      const before = previousCpu.get(process.key);
      seconds = Math.max(0, process.cpuSeconds - (before ?? 0));
    }
    let group = groups.get(owner.key);
    if (!group) groups.set(owner.key, group = { owner, memoryBytes: 0, processes: [], loose: 0, cgroups: new Set() });
    group.memoryBytes += process.memoryBytes;
    group.processes.push({
      pid: process.pid,
      name: process.name,
      cpuPercent: seconds === null ? null : round1(percentOf(seconds)),
      memoryBytes: process.memoryBytes,
    });
    if (viaCgroup) {
      group.cgroups.add(viaCgroup);
      cgroupProcessSeconds.set(viaCgroup, (cgroupProcessSeconds.get(viaCgroup) ?? 0) + (seconds ?? 0));
    } else {
      group.loose += seconds ?? 0;
    }
  }

  const byProcess = (a: ResourceProcess, b: ResourceProcess) =>
    (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0) || b.memoryBytes - a.memoryBytes || a.pid - b.pid;
  const built: ResourceGroup[] = [...groups.values()].map((group) => {
    let cpuPercent: number | null = null;
    if (capacity > 0) {
      let seconds = group.loose;
      for (const path of group.cgroups) {
        const now = reading.cgroupCpuSeconds.get(path);
        const before = previous?.cgroupCpuSeconds.get(path);
        seconds += now !== undefined && before !== undefined && now >= before ? now - before : cgroupProcessSeconds.get(path) ?? 0;
      }
      cpuPercent = round1(Math.min(100, percentOf(seconds)));
    }
    return {
      key: group.owner.key,
      kind: group.owner.kind,
      name: group.owner.name,
      ...(group.owner.convId ? { convId: group.owner.convId } : {}),
      cpuPercent,
      memoryBytes: group.memoryBytes,
      processCount: group.processes.length,
      processes: group.processes.sort(byProcess).slice(0, MAX_PROCESSES),
    };
  });
  const weight = (group: ResourceGroup) => Math.max(
    group.cpuPercent ?? 0,
    machine.totalMemoryBytes > 0 ? (group.memoryBytes / machine.totalMemoryBytes) * 100 : 0,
  );
  const kept = built
    .filter(group => group.memoryBytes > 0 || (group.cpuPercent ?? 0) > 0)
    .sort((a, b) => weight(b) - weight(a) || a.key.localeCompare(b.key));
  const groupsOut = kept.slice(0, MAX_GROUPS).sort((a, b) =>
    (b.cpuPercent ?? 0) - (a.cpuPercent ?? 0) || b.memoryBytes - a.memoryBytes || a.key.localeCompare(b.key));
  return { host: machine.host, groups: groupsOut, omittedGroups: Math.max(0, kept.length - MAX_GROUPS), sampledAt: machine.sampledAt };
}

// ── Relay records ────────────────────────────────────────────────────

/** Claude Code relays from their records in `dir` (`<id>.json`: convId, pid). */
export function readRelayRecords(dir: string): Array<{ id: string; convId: string; pid: number }> {
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.endsWith(".json") && !name.endsWith(".start.json"));
  } catch {
    return [];
  }
  const relays: Array<{ id: string; convId: string; pid: number }> = [];
  for (const name of names) {
    try {
      const record = JSON.parse(readFileSync(join(dir, name), "utf8")) as { convId?: unknown; pid?: unknown };
      if (typeof record.convId === "string" && typeof record.pid === "number") {
        relays.push({ id: name.slice(0, -".json".length), convId: record.convId, pid: record.pid });
      }
    } catch {
      // Being written or removed.
    }
  }
  return relays;
}

// ── Watch ────────────────────────────────────────────────────────────

export interface ResourcesBreakdownWatchDeps {
  send: (client: ConnectedClient, event: Event) => void;
  conversationTitle: (convId: string) => string;
  relays: () => ReadonlyArray<{ id: string; convId: string; pid: number }>;
  shellRunners: () => ReadonlyArray<{ convId: string; unit?: string; pid?: number }>;
  codexConversation?: (threadId: string) => string | undefined;
  createReader?: () => ProcessReader;
  cores?: () => number;
  totalMemoryBytes?: () => number;
  host?: () => string;
  daemonCgroup?: () => string | null;
  now?: () => number;
}

function ownCgroup(): string | null {
  if (process.platform !== "linux") return null;
  const text = readText("/proc/self/cgroup");
  return text ? /^0::(.*)$/m.exec(text)?.[1]?.trim() ?? null : null;
}

function defaultReader(): ProcessReader {
  return process.platform === "darwin" ? createMacReader() : createLinuxReader();
}

export function createResourcesBreakdownWatch(deps: ResourcesBreakdownWatchDeps) {
  const watchers = new Set<ConnectedClient>();
  const createReader = deps.createReader ?? defaultReader;
  const now = deps.now ?? Date.now;
  let reader: ProcessReader | null = null;
  let previous: ProcessReading | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  /** Bumped when sampling stops, so a reading in flight is dropped. */
  let generation = 0;
  let daemonCgroup: string | null | undefined;

  const stop = () => {
    generation++;
    if (timer) clearTimeout(timer);
    timer = null;
    reader = null;
    previous = null;
  };

  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      timer = null;
      void sample();
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  };

  const context = (): OwnerContext => ({
    daemonPid: process.pid,
    daemonCgroup: daemonCgroup ??= (deps.daemonCgroup ?? ownCgroup)(),
    relays: deps.relays(),
    shellRunners: deps.shellRunners(),
    codexConversation: deps.codexConversation,
    conversationTitle: deps.conversationTitle,
  });

  /** Read, push to every watcher (or `only`, with its reqId), schedule the next. */
  const sample = async (only?: { client: ConnectedClient; reqId?: string }): Promise<void> => {
    if (!reader) return;
    const mine = generation;
    const owners = context();
    const cgroups = new Set<string>();
    for (const process of previous?.processes ?? []) if (process.cgroup) cgroups.add(process.cgroup);
    let reading: ProcessReading;
    try {
      reading = await reader.read(cgroups);
    } catch (error) {
      log("debug", `resources breakdown: read failed: ${error instanceof Error ? error.message : error}`);
      if (mine === generation && watchers.size > 0) schedule(timing.intervalMs);
      return;
    }
    if (mine !== generation) return;
    const breakdown = buildBreakdown(reading, previous, owners, {
      cores: (deps.cores ?? (() => cpus().length))(),
      totalMemoryBytes: (deps.totalMemoryBytes ?? totalmem)(),
      host: (deps.host ?? (() => hostname().split(".")[0] || hostname()))(),
      sampledAt: now(),
    });
    const first = previous === null;
    previous = reading;
    for (const client of watchers) {
      if (client.socket.destroyed) {
        watchers.delete(client);
        continue;
      }
      deps.send(client, { type: "resources_breakdown", ...(only?.client === client && only.reqId ? { reqId: only.reqId } : {}), breakdown });
    }
    if (watchers.size === 0) {
      stop();
      return;
    }
    if (!timer) schedule(first ? timing.firstCpuMs : timing.intervalMs);
  };

  const run = (only?: { client: ConnectedClient; reqId?: string }) => {
    const task = sample(only).finally(() => {
      if (running === task) running = null;
    });
    running = task;
  };

  const remove = (client: ConnectedClient): void => {
    if (watchers.delete(client) && watchers.size === 0) stop();
  };

  return {
    /** `resources_breakdown`: start or stop watching. */
    handle(client: ConnectedClient, cmd: { reqId?: string; watch?: boolean }): void {
      if (!cmd.watch) {
        remove(client);
        return;
      }
      watchers.add(client);
      if (!reader) {
        try {
          reader = createReader();
        } catch (error) {
          log("debug", `resources breakdown: unavailable: ${error instanceof Error ? error.message : error}`);
          watchers.delete(client);
          return;
        }
        run({ client, reqId: cmd.reqId });
        return;
      }
      // Sampling already runs: answer with a reading now rather than at the next tick.
      const answer = () => {
        if (!reader || !watchers.has(client)) return;
        if (timer) clearTimeout(timer);
        timer = null;
        run({ client, reqId: cmd.reqId });
      };
      if (running) void running.then(answer);
      else answer();
    },
    remove,
    dispose(): void {
      watchers.clear();
      stop();
    },
    watcherCount: () => watchers.size,
    sampling: () => reader !== null,
    /** Settles once a reading in flight is done (tests). */
    settled: () => running ?? Promise.resolve(),
  };
}
