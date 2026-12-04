/**
 * An app conversation's tool sandbox (docs/app-api.md "Sandbox").
 *
 * Its tools may write only in its working directory and the `writable` paths,
 * never in `readOnly` ones, and may not read `hidden` ones. Under Claude Code,
 * Bash runs in Claude Code's own OS sandbox (bubblewrap on Linux, Seatbelt on
 * macOS) built from these paths, with no way out (allowUnsandboxedCommands:
 * false, failIfUnavailable: true); its file tools (Read, Write, Edit, Grep,
 * Glob…) are checked by the PreToolUse hook (safety-hooks.ts), because
 * permissions are bypassed and Claude Code's sandbox covers only Bash.
 * Other providers are refused at create until Exocortex's own tools have one.
 */

import { existsSync, realpathSync } from "node:fs";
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
}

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
  const unknown = Object.keys(raw).find(key => !["writable", "readOnly", "hidden", "network"].includes(key));
  if (unknown) throw new Error(`sandbox.${unknown} is not a sandbox field (writable, readOnly, hidden, network)`);
  const writable = pathList(raw.writable, "writable");
  const readOnly = pathList(raw.readOnly, "readOnly");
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

/** The sandbox a turn in `cwd` enforces: relative paths are taken from `cwd`. */
export function resolveAppSandbox(spec: AppSandboxSpec, cwd: string): ResolvedAppSandbox {
  const real = (path: string) => realPathOf(isAbsolute(path) ? path : join(cwd, path));
  const network = spec.network === true ? ["*"] : Array.isArray(spec.network) ? [...spec.network] : [];
  return {
    writable: [...new Set([real(cwd), ...(spec.writable ?? []).map(real)])],
    readOnly: [...new Set((spec.readOnly ?? []).map(real))],
    hidden: [...new Set((spec.hidden ?? []).map(real))],
    network,
  };
}

/** Whether `path` is `root` or inside it (both absolute and real). */
export function isWithin(path: string, root: string): boolean {
  if (path === root) return true;
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/**
 * Why the sandbox refuses a file tool's `access` to `path` (absolute or
 * relative to `cwd`), or null when it allows it. `search` is a recursive
 * read (Grep): refused when a hidden path lies anywhere below it.
 */
export function appSandboxDenial(sandbox: ResolvedAppSandbox, access: "read" | "search" | "list" | "write", path: string, cwd: string): string | null {
  const target = realPathOf(isAbsolute(path) ? path : join(cwd, path));
  const hidden = sandbox.hidden.find(root => isWithin(target, root));
  if (hidden) return `Blocked by this conversation's sandbox: ${target} is hidden.`;
  if (access === "search") {
    const below = sandbox.hidden.find(root => isWithin(root, target));
    if (below) return `Blocked by this conversation's sandbox: searching ${target} would read the hidden ${below}; search a directory that does not contain it.`;
  }
  if (access !== "write") return null;
  const readOnly = sandbox.readOnly.find(root => isWithin(target, root));
  if (readOnly) return `Blocked by this conversation's sandbox: ${readOnly} is read-only.`;
  if (!sandbox.writable.some(root => isWithin(target, root))) {
    return `Blocked by this conversation's sandbox: only ${sandbox.writable.join(", ")} can be written (${target} is outside).`;
  }
  return null;
}

/** Claude Code's `sandbox` option for it: Bash always sandboxed, with no way out. */
export function claudeCodeSandboxSettings(sandbox: ResolvedAppSandbox) {
  return {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    filesystem: {
      // The working directory is Claude Code's own and writable already.
      ...(sandbox.writable.length > 1 ? { allowWrite: sandbox.writable.slice(1) } : {}),
      ...(sandbox.readOnly.length ? { denyWrite: sandbox.readOnly } : {}),
      ...(sandbox.hidden.length ? { denyRead: sandbox.hidden } : {}),
    },
    network: { allowedDomains: sandbox.network, strictAllowlist: true },
  };
}
