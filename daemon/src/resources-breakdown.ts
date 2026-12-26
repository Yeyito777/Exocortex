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
 * 2. Its ancestry: a descendant of a conversation command, a relay, a
 *    shell runner or the daemon. Includes checks in anonymous systemd scopes.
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
 * Linux reads /proc in a worker (linux-processes.ts); macOS runs `ps` (twice when interpreters need their script).
 */

import { readLinuxProcesses, runCommand } from "./commands";
import { readdir, readFile } from "fs/promises";
import { cpus, hostname, totalmem } from "os";
import { basename, join } from "path";
import type { Event, ResourceGroup, ResourceProcess, ResourcesBreakdown } from "./protocol";
import type { ConnectedClient } from "./server";
import { CODEX_SCOPE, INTERPRETERS, interpreterLabel, readText, type ProcessReader, type ProcessReading, type RawProcess } from "./linux-processes";
import { log } from "./log";

const PUSH_INTERVAL_MS = 2_000;
/** The first reading with CPU follows the instant one this soon. */
const FIRST_CPU_MS = 500;
const MAX_GROUPS = 60;
const MAX_PROCESSES = 8;
/** Retain request IDs across transient failures, bounded per repeatedly subscribing client. */
const MAX_RETRY_IDS = 64;

let timing = { intervalMs: PUSH_INTERVAL_MS, firstCpuMs: FIRST_CPU_MS };

/** Shrink the watch's waits in tests; call with no argument to restore them. */
export function setResourcesBreakdownTimingForTest(next?: { intervalMs: number; firstCpuMs: number }): void {
  timing = next ?? { intervalMs: PUSH_INTERVAL_MS, firstCpuMs: FIRST_CPU_MS };
}

// ── Readings ─────────────────────────────────────────────────────────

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
  // systemd-run --scope moves a check and all its workers out of the
  // command's cgroup. The launcher stays in it, and is still their ancestor.
  for (const process of processes) {
    if (!process.cgroup) continue;
    if (CODEX_SCOPE.test(process.cgroup)) {
      const convId = process.codexThreadId && context.codexConversation?.(process.codexThreadId);
      roots.set(process.pid, convId ? conversationOwner(convId, context) : CODEX_OWNER);
    } else if (process.envConvId && !roots.has(process.pid)) {
      roots.set(process.pid, conversationOwner(process.envConvId, context));
    }
  }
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
      owners.set(process.key, { owner: roots.get(process.pid)!, viaCgroup: null });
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
export async function readRelayRecords(dir: string): Promise<OwnerContext["relays"]> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter(name => name.endsWith(".json") && !name.endsWith(".start.json"));
  } catch {
    return [];
  }
  const relays: Array<{ id: string; convId: string; pid: number }> = [];
  // Bound open files and leave the main thread free while storage is slow.
  const batchSize = 8;
  for (let i = 0; i < names.length; i += batchSize) {
    const batch = await Promise.all(names.slice(i, i + batchSize).map(async name => {
      try {
        const record = JSON.parse(await readFile(join(dir, name), "utf8")) as { convId?: unknown; pid?: unknown };
        if (typeof record.convId === "string" && typeof record.pid === "number") {
          return { id: name.slice(0, -".json".length), convId: record.convId, pid: record.pid };
        }
      } catch {
        // Being written or removed.
      }
    }));
    for (const relay of batch) if (relay) relays.push(relay);
  }
  return relays;
}

// ── Watch ────────────────────────────────────────────────────────────

export interface ResourcesBreakdownWatchDeps {
  send: (client: ConnectedClient, event: Event) => void;
  conversationTitle: (convId: string) => string;
  relays: () => OwnerContext["relays"] | Promise<OwnerContext["relays"]>;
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
  return process.platform === "darwin" ? createMacReader() : { read: readLinuxProcesses };
}

export function createResourcesBreakdownWatch(deps: ResourcesBreakdownWatchDeps) {
  // One probe answers all outstanding watch requests. Unwatch drops their IDs too.
  const watchers = new Map<ConnectedClient, string[]>();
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
      run();
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  };

  const context = (relays: OwnerContext["relays"]): OwnerContext => ({
    daemonPid: process.pid,
    daemonCgroup: daemonCgroup ??= (deps.daemonCgroup ?? ownCgroup)(),
    relays,
    shellRunners: deps.shellRunners(),
    codexConversation: deps.codexConversation,
    conversationTitle: deps.conversationTitle,
  });

  const stillWatching = (mine: number) => {
    if (mine !== generation) return false;
    for (const client of watchers.keys()) {
      if (client.socket.destroyed) watchers.delete(client);
    }
    if (!watchers.size) stop();
    return watchers.size > 0;
  };

  const sample = async (source: ProcessReader, mine: number): Promise<void> => {
    const relays = deps.relays();
    const records = relays instanceof Promise ? await relays : relays;
    if (!stillWatching(mine)) return;
    const owners = context(records);
    const reading = await source.read("current");
    if (!stillWatching(mine)) return;
    const breakdown = buildBreakdown(reading, previous, owners, {
      cores: (deps.cores ?? (() => cpus().length))(),
      totalMemoryBytes: (deps.totalMemoryBytes ?? totalmem)(),
      host: (deps.host ?? (() => hostname().split(".")[0] || hostname()))(),
      sampledAt: now(),
    });
    const first = previous === null;
    previous = reading;
    for (const [client, ids] of watchers) {
      if (!ids.length) deps.send(client, { type: "resources_breakdown", breakdown });
      for (const reqId of ids) deps.send(client, { type: "resources_breakdown", reqId, breakdown });
      ids.length = 0;
    }
    schedule(first ? timing.firstCpuMs : timing.intervalMs);
  };

  const run = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (running || !reader) return;
    const mine = generation;
    running = sample(reader, mine).catch(error => {
      log("debug", `resources breakdown: read failed: ${error instanceof Error ? error.message : error}`);
      if (!stillWatching(mine)) return;
      // The first successful sample still answers the watch requests.
      for (const ids of watchers.values()) {
        if (ids.length > MAX_RETRY_IDS) ids.splice(0, ids.length - MAX_RETRY_IDS);
      }
      schedule(timing.intervalMs);
    }).finally(() => {
      running = null;
      // A close and reopen while reading invalidates the result. Start the
      // new watch only once the old probe has finished using the worker.
      if (reader && !timer) run();
    });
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
      if (!reader) {
        try {
          reader = createReader();
        } catch (error) {
          log("debug", `resources breakdown: unavailable: ${error instanceof Error ? error.message : error}`);
          return;
        }
      }
      let ids = watchers.get(client);
      if (!ids) watchers.set(client, ids = []);
      if (cmd.reqId) ids.push(cmd.reqId);
      run();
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
