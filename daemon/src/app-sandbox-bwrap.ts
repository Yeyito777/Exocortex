/**
 * Shell commands of a sandboxed app conversation whose tools the daemon runs
 * (OpenAI's exec_command, the other providers' bash): run under bubblewrap
 * built from the conversation's ResolvedAppSandbox (docs/app-api.md
 * "Sandbox"), as Claude Code's OS sandbox does for Claude models.
 *
 * The filesystem is the host's, read-only; each private root, hidden path and
 * sandbox path is mounted over it, parents before children, so the most
 * specific path decides exactly as appSandboxCanRead and appSandboxDenial do:
 * an unreadable directory becomes an empty read-only tmpfs (the temp
 * directories an empty writable one, scratch for that command), an
 * unreadable file /dev/null, a readable path a read-only bind and a writable
 * one a read-write bind. The conversation's own temporary directory is its
 * $TMPDIR. A seccomp filter refuses Unix sockets (the daemon's socket, D-Bus,
 * Docker…) and io_uring, which could open them past it; a new network
 * namespace leaves no network when the sandbox allows none. A new PID
 * namespace hides every other process (and their /proc/PID/environ). Linux
 * only; there is no fallback: without bwrap the command is refused.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeDir } from "@exocortex/shared/paths";
import { appSandboxCanRead, claudeTempDir, isWithin, realPathOf, type ResolvedAppSandbox } from "./app-sandbox";
import { ensureSandboxShellTempDir } from "./app-workspaces";

// ── Seccomp ─────────────────────────────────────────────────────────

const AUDIT_ARCH = { x64: 0xc000003e, arm64: 0xc00000b7 } as const;
const SYSCALLS = { x64: { socket: 41, io_uring_setup: 425 }, arm64: { socket: 198, io_uring_setup: 425 } } as const;
const AF_UNIX = 1;
const EPERM = 1;
const ENOSYS = 38;
const RET_ALLOW = 0x7fff0000;
const RET_ERRNO = 0x00050000;
const RET_KILL_PROCESS = 0x80000000;
const LD_ABS_W = 0x20;
const JEQ_K = 0x15;
const JGE_K = 0x35;
const RET_K = 0x06;

type Insn = { code: number; jt?: string | number; jf?: string | number; k: number; label?: string };

/**
 * The classic BPF program bwrap's --seccomp loads: socket(AF_UNIX, …) fails
 * with EPERM, io_uring_setup with ENOSYS; another architecture's syscalls
 * (and x86-64's x32 ones) kill the process; everything else is allowed.
 */
export function seccompProgram(arch: string = process.arch): Buffer {
  if (arch !== "x64" && arch !== "arm64") throw new Error(`sandbox: no seccomp filter for ${arch}`);
  const nr = SYSCALLS[arch];
  const program: Insn[] = [
    { code: LD_ABS_W, k: 4 },
    { code: JEQ_K, k: AUDIT_ARCH[arch], jt: 0, jf: "kill" },
    { code: LD_ABS_W, k: 0 },
    ...(arch === "x64" ? [{ code: JGE_K, k: 0x40000000, jt: "kill", jf: 0 }] : []),
    { code: JEQ_K, k: nr.socket, jt: 0, jf: "uring" },
    { code: LD_ABS_W, k: 16 },
    { code: JEQ_K, k: AF_UNIX, jt: "eperm", jf: "allow" },
    { label: "uring", code: JEQ_K, k: nr.io_uring_setup, jt: "enosys", jf: "allow" },
    { label: "allow", code: RET_K, k: RET_ALLOW },
    { label: "eperm", code: RET_K, k: RET_ERRNO | EPERM },
    { label: "enosys", code: RET_K, k: RET_ERRNO | ENOSYS },
    { label: "kill", code: RET_K, k: RET_KILL_PROCESS },
  ];
  const labels = new Map(program.flatMap((insn, i) => insn.label ? [[insn.label, i] as const] : []));
  const jump = (target: string | number | undefined, at: number) => {
    if (target === undefined || typeof target === "number") return target ?? 0;
    const offset = labels.get(target)! - at - 1;
    if (offset < 0 || offset > 255) throw new Error("seccomp: bad jump");
    return offset;
  };
  const out = Buffer.alloc(program.length * 8);
  program.forEach((insn, i) => {
    out.writeUInt16LE(insn.code, i * 8);
    out.writeUInt8(jump(insn.jt, i), i * 8 + 2);
    out.writeUInt8(jump(insn.jf, i), i * 8 + 3);
    out.writeUInt32LE(insn.k >>> 0, i * 8 + 4);
  });
  return out;
}

/** The filter, written once under the runtime directory for bwrap to read on fd 3. */
function seccompFile(): string {
  const program = seccompProgram();
  const dir = join(runtimeDir(), "app-sandbox");
  const path = join(dir, `seccomp-${process.arch}.bpf`);
  try {
    if (readFileSync(path).equals(program)) return path;
  } catch { /* missing */ }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, program, { mode: 0o600 });
  renameSync(temp, path);
  return path;
}

// ── Mounts ──────────────────────────────────────────────────────────

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

/** The temp directories: unreadable, they become an empty writable scratch tmpfs rather than a read-only one. */
function tempRoots(): string[] {
  return [...new Set([tmpdir(), "/tmp", "/var/tmp"].filter(existsSync).map(realPathOf))];
}

/** Where shell commands may write: the writable paths and the conversation's own temporary directory. */
function writableRoots(sandbox: ResolvedAppSandbox): string[] {
  return [...sandbox.writable, ...(sandbox.tempDir ? [claudeTempDir(sandbox.tempDir)] : [])];
}

/** bwrap's mount arguments for the sandbox's paths, after `--ro-bind / /`. */
export function bwrapMountArgs(sandbox: ResolvedAppSandbox): string[] {
  const writable = writableRoots(sandbox);
  const scratch = tempRoots();
  const points = [...new Set([
    ...(sandbox.privateRoots ?? []),
    ...(sandbox.readable ?? []),
    ...writable,
    ...sandbox.readOnly,
    ...sandbox.hidden,
  ])].filter(existsSync)
    .filter(path => !sandbox.hidden.some(root => root !== path && isWithin(path, root)))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  const args: string[] = [];
  const remount: string[] = [];
  for (const path of points) {
    const readable = !sandbox.hidden.includes(path) && appSandboxCanRead(sandbox, path);
    if (!readable) {
      if (!isDirectory(path)) {
        args.push("--ro-bind", "/dev/null", path);
        continue;
      }
      args.push("--tmpfs", path);
      if (sandbox.hidden.includes(path) || !scratch.includes(path)) remount.push("--remount-ro", path);
      continue;
    }
    const canWrite = writable.some(root => isWithin(path, root)) && !sandbox.readOnly.some(root => isWithin(path, root));
    args.push(canWrite ? "--bind" : "--ro-bind", path, path);
  }
  // Read-only only once every mount point inside them has been made.
  return [...args, ...remount];
}

/** bwrap's whole argument list (without the command): filesystem, namespaces, seccomp on fd 3. */
export function bwrapArgs(sandbox: ResolvedAppSandbox, cwd: string, options: { tty?: boolean } = {}): string[] {
  return [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    ...bwrapMountArgs(sandbox),
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup-try",
    ...(sandbox.network.includes("*") ? [] : ["--unshare-net"]),
    "--die-with-parent",
    ...(options.tty ? [] : ["--new-session"]),
    "--chdir", cwd,
    "--seccomp", "3",
    "--",
  ];
}

/** What the shell runner needs to run a command in the sandbox: a command prefix and its environment. */
export interface SandboxedShell {
  /** argv before the shell: `sh -c 'exec bwrap … 3<filter' …`. */
  wrap: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * The launch of a shell command in `cwd` under the sandbox; throws (so the
 * command is refused) when it cannot be confined. Exocortex's own variables
 * (its socket, the parent conversation) are left out of `env`.
 */
export function sandboxedShell(sandbox: ResolvedAppSandbox, cwd: string, env: NodeJS.ProcessEnv, options: { tty?: boolean } = {}): SandboxedShell {
  if (process.platform !== "linux") throw new Error("this conversation's sandbox needs Linux (bubblewrap) to run shell commands");
  if (sandbox.network.length && !sandbox.network.includes("*")) throw new Error("this conversation's sandbox allows only some domains, which shell commands run by Exocortex cannot enforce");
  const bwrap = Bun.which("bwrap", { PATH: process.env.PATH ?? "" });
  if (!bwrap) throw new Error("this conversation's sandbox needs bubblewrap (bwrap), which is not installed: the command was not run");
  const target = realPathOf(cwd);
  if (!appSandboxCanRead(sandbox, target) || sandbox.hidden.some(root => isWithin(target, root))) {
    throw new Error(`Blocked by this conversation's sandbox: ${target} is not readable, so commands cannot run in it.`);
  }
  const shellTemp = sandbox.tempDir ? ensureSandboxShellTempDir(sandbox.tempDir) : undefined;
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("EXOCORTEX_")));
  return {
    wrap: ["/bin/sh", "-c", 'exec "$0" "$@" 3<"$EXO_SANDBOX_SECCOMP"', bwrap, ...bwrapArgs(sandbox, target, options)],
    env: {
      ...clean,
      ...(shellTemp ? { TMPDIR: shellTemp, TMP: shellTemp, TEMP: shellTemp } : {}),
      EXO_SANDBOX_SECCOMP: seccompFile(),
    },
  };
}
