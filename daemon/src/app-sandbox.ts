/**
 * An app conversation's tool sandbox (docs/app-api.md "Sandbox").
 *
 * Its tools may write only in its working directory and the `writable` paths,
 * never in `readOnly` ones, and may not read `hidden` ones. They cannot read
 * the user's private directories (home, temp directories, runtime directory,
 * mounted drives: privateRoots) either, except the working directory, the
 * sandbox's own paths, `readable` ones, toolchain caches (TOOLCHAIN_DIRS) and
 * Claude Code's files for the conversation; the more specific path decides.
 * Its temporary directory is its own (`tempDir`, Claude Code's
 * CLAUDE_CODE_TMPDIR), never the one every Claude Code process shares.
 * Under Claude Code,
 * Bash runs in Claude Code's own OS sandbox (bubblewrap on Linux, Seatbelt on
 * macOS) built from these paths, with no way out (allowUnsandboxedCommands:
 * false, failIfUnavailable: true); its file tools (Read, Write, Edit, Grep,
 * Glob…) are checked by the PreToolUse hook (safety-hooks.ts), because
 * permissions are bypassed and Claude Code's sandbox covers only Bash.
 * Other providers are refused at create until Exocortex's own tools have one.
 */

import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { APP_SANDBOX_MAX_ENTRIES, type AppSandboxSpec } from "@exocortex/shared/app-api";
import type { ProviderId } from "./messages";

/** A sandbox with every path absolute and real (symlinks resolved), as a turn enforces it. */
export interface ResolvedAppSandbox {
  /** The working directory first, then the `writable` paths. */
  writable: string[];
  readOnly: string[];
  hidden: string[];
  /** Domains shell commands may reach; `["*"]` for any, `[]` for none. */
  network: string[];
  /**
   * The user's private directories, unreadable but for `readable` paths in
   * them. Absent in a sandbox resolved by a daemon before Dec 5 2026 (a
   * process adopted from one), which left them readable.
   */
  privateRoots?: string[];
  /** Readable even inside `privateRoots`: the sandbox's own paths, `readable`, toolchains, Claude Code's files. */
  readable?: string[];
  /** The conversation's own CLAUDE_CODE_TMPDIR; Claude Code works in its `claude-<uid>` (claudeTempDir). */
  tempDir?: string;
}

/**
 * Toolchain directories under the home directory that stay readable: build
 * tool caches and installed JDKs and Python packages, without which a
 * compiler or script run in the sandbox fails. No credentials live in them
 * (Gradle's are in ~/.gradle/gradle.properties, Maven's in ~/.m2/settings.xml).
 */
export const TOOLCHAIN_DIRS = [
  ".gradle/caches",
  ".gradle/wrapper/dists",
  ".gradle/jdks",
  ".m2/repository",
  ".jdks",
  ".sdkman/candidates",
  ".local/lib",
  "Library/Java/JavaVirtualMachines",
];

/** Built-in tools a sandboxed conversation may not have: they act outside it. */
const UNSANDBOXED_TOOLS = ["exo"];

function pathList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(entry => typeof entry === "string" && entry.length > 0 && !entry.includes("\0"))) {
    throw new Error(`sandbox.${field} must be an array of paths`);
  }
  if (value.length > APP_SANDBOX_MAX_ENTRIES) throw new Error(`sandbox.${field} has more than ${APP_SANDBOX_MAX_ENTRIES} entries`);
  return [...new Set(value as string[])];
}

/** A create request's `sandbox`, validated; undefined when it asks for none. Throws naming the problem. */
export function parseAppSandbox(value: unknown): AppSandboxSpec | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (value === true) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("sandbox must be an object");
  const raw = value as Record<string, unknown>;
  const unknown = Object.keys(raw).find(key => !["writable", "readOnly", "readable", "hidden", "network"].includes(key));
  if (unknown) throw new Error(`sandbox.${unknown} is not a sandbox field (writable, readOnly, readable, hidden, network)`);
  const writable = pathList(raw.writable, "writable");
  const readOnly = pathList(raw.readOnly, "readOnly");
  const readable = pathList(raw.readable, "readable");
  const hidden = pathList(raw.hidden, "hidden");
  let network: boolean | string[] | undefined;
  if (raw.network !== undefined) {
    if (typeof raw.network === "boolean") network = raw.network;
    else if (Array.isArray(raw.network) && raw.network.every(entry => typeof entry === "string" && /^(\*\.)?[A-Za-z0-9.-]+$|^\*$/.test(entry))) {
      if (raw.network.length > APP_SANDBOX_MAX_ENTRIES) throw new Error(`sandbox.network has more than ${APP_SANDBOX_MAX_ENTRIES} entries`);
      network = [...new Set(raw.network as string[])];
    } else {
      throw new Error("sandbox.network must be true, false or an array of domains (e.g. \"*.example.com\")");
    }
  }
  return {
    ...(writable ? { writable } : {}),
    ...(readOnly ? { readOnly } : {}),
    ...(readable ? { readable } : {}),
    ...(hidden ? { hidden } : {}),
    ...(network !== undefined ? { network } : {}),
  };
}

/** Whether a conversation with these tools on this provider can have a sandbox; throws saying why not. */
export function checkAppSandboxSurface(builtin: readonly string[] | "all", provider: ProviderId): void {
  if (provider !== "anthropic") throw new Error(`sandbox is only available on Claude models (anthropic) for now, not ${provider}`);
  if (builtin === "all") throw new Error("sandbox needs an explicit tools.builtin list: \"all\" includes tools that act outside it");
  const outside = builtin.find(name => UNSANDBOXED_TOOLS.includes(name));
  if (outside) throw new Error(`Built-in tool ${outside} is not available in a sandbox: it acts outside it`);
}

/** `path` with symlinks resolved, also when it (or its last parts) does not exist yet. */
export function realPathOf(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    if (existsSync(current)) {
      try {
        return missing.length ? join(realpathSync(current), ...missing.reverse()) : realpathSync(current);
      } catch {
        break;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    missing.push(basename(current));
    current = parent;
  }
  return resolve(path);
}

/** Where Claude Code works inside a CLAUDE_CODE_TMPDIR: its shell commands' $TMPDIR and background task output. */
export function claudeTempDir(tempDir: string): string {
  return join(tempDir, `claude-${typeof process.getuid === "function" ? process.getuid() : "user"}`);
}

/**
 * The user's private directories, real and existing: the home directory (and
 * the other users' beside it), temp directories, the runtime directory and
 * mount points of other drives. Never `/` or a directory holding the system.
 */
export function privateRoots(home: string = homedir()): string[] {
  const candidates = [home, tmpdir(), "/tmp", "/var/tmp", process.env.XDG_RUNTIME_DIR, "/mnt", "/media", "/run/media", "/srv"];
  if (["/home", "/Users"].includes(dirname(home))) candidates.push(dirname(home));
  const roots = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || !isAbsolute(candidate) || !existsSync(candidate)) continue;
    const real = realPathOf(candidate);
    if (real === sep || ["/usr", "/bin", "/etc", "/lib", "/System"].some(system => isWithin(system, real))) continue;
    roots.add(real);
  }
  return [...roots];
}

/** What else a turn's sandbox needs besides the spec: the conversation's temp directory and Claude Code's files. */
export interface AppSandboxContext {
  /** Its own temporary directory (app-workspaces.ts appSandboxTempDir). */
  tempDir?: string;
  /** Claude Code's project directory for the working directory: saved tool output the model is told to read. */
  claudeProjectDir?: string;
  home?: string;
}

/** The sandbox a turn in `cwd` enforces: relative paths are taken from `cwd`. */
export function resolveAppSandbox(spec: AppSandboxSpec, cwd: string, context: AppSandboxContext = {}): ResolvedAppSandbox {
  const real = (path: string) => realPathOf(isAbsolute(path) ? path : join(cwd, path));
  const network = spec.network === true ? ["*"] : Array.isArray(spec.network) ? [...spec.network] : [];
  const home = context.home ?? homedir();
  const writable = [...new Set([real(cwd), ...(spec.writable ?? []).map(real)])];
  const readOnly = [...new Set((spec.readOnly ?? []).map(real))];
  const hidden = [...new Set((spec.hidden ?? []).map(real))];
  const tempDir = context.tempDir ? realPathOf(context.tempDir) : undefined;
  const toolchains = TOOLCHAIN_DIRS.map(dir => join(home, dir)).filter(dir => existsSync(dir)).map(real);
  const readable = [...new Set([
    ...writable,
    ...readOnly,
    ...(spec.readable ?? []).map(real),
    ...toolchains,
    ...(context.claudeProjectDir ? [real(context.claudeProjectDir)] : []),
    ...(tempDir ? [claudeTempDir(tempDir)] : []),
  ])].filter(path => !hidden.some(root => isWithin(path, root)));
  return {
    writable,
    readOnly,
    hidden,
    network,
    privateRoots: privateRoots(home),
    readable,
    ...(tempDir ? { tempDir } : {}),
  };
}

/** Whether `path` is `root` or inside it (both absolute and real). */
export function isWithin(path: string, root: string): boolean {
  if (path === root) return true;
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/**
 * Whether the sandbox lets its tools read `path` (absolute and real), hidden
 * paths aside: outside the private roots, or where the most specific of the
 * private and readable paths holding it is a readable one (as Claude Code's
 * OS sandbox decides between its denyRead and allowRead).
 */
export function appSandboxCanRead(sandbox: ResolvedAppSandbox, path: string): boolean {
  if (!sandbox.privateRoots) return true;
  const depth = (roots: readonly string[]) => Math.max(-1, ...roots.filter(root => isWithin(path, root)).map(root => root.length));
  const denied = depth(sandbox.privateRoots);
  return denied < 0 || depth(sandbox.readable ?? []) >= denied;
}

/**
 * Why the sandbox refuses a file tool's `access` to `path` (absolute or
 * relative to `cwd`), or null when it allows it. `search` (Grep) and `list`
 * (Glob) are recursive: refused when a path they may not read lies anywhere
 * below them.
 */
export function appSandboxDenial(sandbox: ResolvedAppSandbox, access: "read" | "search" | "list" | "write", path: string, cwd: string): string | null {
  const target = realPathOf(isAbsolute(path) ? path : join(cwd, path));
  const hidden = sandbox.hidden.find(root => isWithin(target, root));
  if (hidden) return `Blocked by this conversation's sandbox: ${target} is hidden.`;
  if (access === "write") {
    const readOnly = sandbox.readOnly.find(root => isWithin(target, root));
    if (readOnly) return `Blocked by this conversation's sandbox: ${readOnly} is read-only.`;
    const writable = [...sandbox.writable, ...(sandbox.tempDir ? [claudeTempDir(sandbox.tempDir)] : [])];
    if (!writable.some(root => isWithin(target, root))) {
      return `Blocked by this conversation's sandbox: only ${writable.join(", ")} can be written (${target} is outside).`;
    }
  }
  if (!appSandboxCanRead(sandbox, target)) {
    return `Blocked by this conversation's sandbox: ${target} is among the user's private files, which it cannot read (only its working directory and the paths it was given).`;
  }
  if (access === "search" || access === "list") {
    const verb = access === "search" ? "searching" : "listing";
    const below = sandbox.hidden.find(root => isWithin(root, target))
      ?? (sandbox.privateRoots ?? []).find(root => isWithin(root, target) && !appSandboxCanRead(sandbox, root));
    if (below) return `Blocked by this conversation's sandbox: ${verb} ${target} would read ${below}, which it cannot read; use a directory that does not contain it.`;
  }
  return null;
}

/** Claude Code's `sandbox` option for it: Bash always sandboxed, with no way out. */
export function claudeCodeSandboxSettings(sandbox: ResolvedAppSandbox) {
  const denyRead = [...new Set([...(sandbox.privateRoots ?? []), ...sandbox.hidden])];
  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    filesystem: {
      // The working directory and Claude Code's temp directory are writable already.
      ...(sandbox.writable.length > 1 ? { allowWrite: sandbox.writable.slice(1) } : {}),
      ...(sandbox.readOnly.length ? { denyWrite: sandbox.readOnly } : {}),
      ...(denyRead.length ? { denyRead } : {}),
      ...(sandbox.readable?.length ? { allowRead: sandbox.readable } : {}),
    },
    network: { allowedDomains: sandbox.network, strictAllowlist: true },
  };
}
