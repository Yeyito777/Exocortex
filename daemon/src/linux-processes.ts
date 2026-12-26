/**
 * Every process of this machine and its CPU and memory, from Linux's /proc:
 * /proc/<pid>/stat each time, its cgroup and command line again when the command changes.
 *
 * Reading a process's stat waits while that process changes its memory map, so
 * one reading of a busy machine can block for a second: the daemon has it done
 * in the command worker (readLinuxProcesses in commands.ts).
 */

import { readdirSync, readFileSync, readlinkSync } from "fs";
import { basename, join } from "path";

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

/** The breakdown needs a CPU baseline for each group in this very scan.
 * Callers interested only in RSS can request an empty set instead. */
export type CgroupSelection = "current" | ReadonlySet<string>;

export interface ProcessReader {
  read(cgroups: CgroupSelection): Promise<ProcessReading>;
}

export const INTERPRETERS = /^(bun|node|deno|python[\d.]*|ruby|perl|uv)$/;
/** Script names that say little alone: shown with their directory. */
const GENERIC_SCRIPTS = /^(main|index|cli|app|server|run|__main__)\.[a-z]+$/;
const PLAIN_DIRS = new Set(["src", "dist", "bin", "lib", "build", "out", "scripts"]);

/** "bun relay.ts" from an interpreter's argv; the interpreter's own name without a script. */
export function interpreterLabel(command: string, argv: readonly string[]): string {
  if (command === "bun" && argv[1] === "check" && argv.includes("-p")) {
    const pkg = argv[argv.indexOf("-p") + 1];
    if (pkg && /^[a-zA-Z0-9_-]+$/.test(pkg)) return `bun check ${pkg}`;
  }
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

/** The scope of Codex's server: outsideDaemonUnit() names it (tools/shell-runner.ts). */
export const CODEX_SCOPE = /\/exocortex-codex-[0-9a-f]+\.scope$/;
const PF_KTHREAD = 0x00200000;

export interface LinuxReaderOptions {
  procDir?: string;
  cgroupDir?: string;
  read?: (path: string) => string | null;
  ticksPerSecond?: number;
  pageSize?: number;
  now?: () => number;
}

export function readText(path: string): string | null {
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
  // An exec can replace a launcher in place. Keep the same CPU key but
  // refresh metadata when stat reports a different command.
  type ProcessInfo = Pick<RawProcess, "cgroup" | "name" | "envConvId" | "codexThreadId"> & { comm: string };
  let known = new Map<string, ProcessInfo>();
  return {
    async read(cgroups) {
      const at = now();
      const processes: RawProcess[] = [];
      const seen: typeof known = new Map();
      const current = cgroups === "current" ? new Set<string>() : null;
      let names: string[];
      try {
        names = readdirSync(procDir);
      } catch {
        names = [];
      }
      for (const [index, name] of names.entries()) {
        // The worker's other commands start in between.
        if (index % 64 === 63) await new Promise(resolve => setImmediate(resolve));
        const first = name.charCodeAt(0);
        if (first < 48 || first > 57) continue;
        const stat = parseProcStat(read(join(procDir, name, "stat")) ?? "");
        if (!stat) continue;
        const pid = Number(name);
        const key = `${pid}:${stat.start}`;
        const kernel = (stat.flags & PF_KTHREAD) !== 0;
        let info = known.get(key);
        if (info?.comm !== stat.comm) {
          const cgroupLine = kernel ? null : read(join(procDir, name, "cgroup"));
          const cgroup = cgroupLine ? /^0::(.*)$/m.exec(cgroupLine)?.[1]?.trim() ?? null : null;
          let label = stat.comm;
          if (!kernel && INTERPRETERS.test(stat.comm)) {
            const argv = (read(join(procDir, name, "cmdline")) ?? "").split("\0");
            label = interpreterLabel(stat.comm, argv);
            // Parallel workers have no current test file in argv. Each suite
            // runs from its package directory, even for nested bun tests.
            if (label === "bun test") {
              try {
                const pkg = basename(readlinkSync(join(procDir, name, "cwd")));
                if (/^[a-zA-Z0-9_.-]+$/.test(pkg)) label += ` ${pkg}`;
              } catch { /* exited, or another user's process */ }
            }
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
          info = { comm: stat.comm, cgroup, name: label, ...(envConvId ? { envConvId } : {}), ...(codexThreadId ? { codexThreadId } : {}) };
        }
        if (info.cgroup) current?.add(info.cgroup);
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
      for (const path of current ?? cgroups) {
        const usage = parseCgroupCpuStat(read(join(cgroupDir, path, "cpu.stat")) ?? "");
        if (usage !== null) cgroupCpuSeconds.set(path, usage);
      }
      return { processes, cgroupCpuSeconds, at };
    },
  };
}
