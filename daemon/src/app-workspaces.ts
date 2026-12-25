/**
 * Working directories and Claude Code session files of app conversations
 * (docs/app-api.md).
 *
 * An app may give its own `cwd`, which the daemon never creates, moves or
 * deletes. Without one, an ephemeral conversation works in a temporary
 * directory under this instance's root in the system temp directory, and a
 * saved or temporary one in the usual per-conversation workspace. Deleting an
 * app conversation removes only these daemon-created directories, after
 * checking each is where the daemon puts them, and the Claude Code session
 * files of its turns.
 *
 * A sandboxed app conversation (app-sandbox.ts) also gets a private temporary
 * directory of its own, never the temp directory every Claude Code process of
 * the user shares; it is removed with the conversation.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { conversationWorkspaceDir, conversationWorkspacesDir, dataDir } from "@exocortex/shared/paths";
import { getAppRecord, type AppConversationRecord } from "./app-registry";
import { log } from "./log";
import { claudeTempDir } from "./app-sandbox";

let ephemeralRootOverride: string | null = null;
let sandboxTempRootOverride: string | null = null;
let claudeConfigDirOverride: string | null = null;

/** Tests use scratch directories. */
export function setAppWorkspaceRootsForTests(roots: { ephemeral?: string | null; sandboxTemp?: string | null; claudeConfig?: string | null }): void {
  if (roots.ephemeral !== undefined) ephemeralRootOverride = roots.ephemeral;
  if (roots.sandboxTemp !== undefined) sandboxTempRootOverride = roots.sandboxTemp;
  if (roots.claudeConfig !== undefined) claudeConfigDirOverride = roots.claudeConfig;
}

const uid = () => typeof process.getuid === "function" ? process.getuid() : "user";
const instanceId = (length: number) => createHash("sha256").update(resolve(dataDir())).digest("hex").slice(0, length);

/** This daemon instance's root for ephemeral working directories. */
export function ephemeralWorkspaceRoot(): string {
  if (ephemeralRootOverride) return ephemeralRootOverride;
  return join(tmpdir(), `exocortex-apps-${uid()}-${instanceId(12)}`);
}

// ── Sandbox temporary directories ───────────────────────────────────

/**
 * This daemon instance's root for sandboxed conversations' temporary
 * directories. Kept short: Claude Code makes Unix sockets under it, whose
 * paths may not exceed ~104 bytes (on macOS /tmp, as Claude Code itself
 * uses, rather than the long per-user $TMPDIR).
 */
export function sandboxTempRoot(): string {
  if (sandboxTempRootOverride) return sandboxTempRootOverride;
  return join(process.platform === "darwin" ? "/tmp" : tmpdir(), `exo-sbx-${uid()}-${instanceId(8)}`);
}

/** A sandboxed conversation's private temporary directory (Claude Code's CLAUDE_CODE_TMPDIR); not created. */
export function appSandboxTempDir(convId: string): string {
  const root = resolve(sandboxTempRoot());
  const path = resolve(root, convId);
  if (dirname(path) !== root || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(convId)) throw new Error(`Invalid conversation id: ${convId}`);
  return path;
}

/**
 * Create `path` (mode 0700) if missing, and make sure it is a real directory
 * of this user that nobody else can enter: in a shared temp directory
 * another user could have made it first, or left a symlink there.
 */
function ensurePrivateDir(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  const owner = typeof process.getuid === "function" ? process.getuid() : stat.uid;
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== owner || (stat.mode & 0o077) !== 0) {
    throw new Error(`Refusing ${path} as a sandbox temporary directory: not a private directory of this user`);
  }
}

/** Create (or check) a sandboxed conversation's private temporary directory; throws when it is not safe to use. */
export function ensureAppSandboxTempDir(path: string): string {
  const root = resolve(sandboxTempRoot());
  if (dirname(resolve(path)) !== root) throw new Error(`Not a sandbox temporary directory: ${path}`);
  mkdirSync(dirname(root), { recursive: true });
  ensurePrivateDir(root);
  ensurePrivateDir(path);
  return path;
}

/** Create (or check) the $TMPDIR shell commands get inside a sandbox temporary directory (claudeTempDir); returns it. */
export function ensureSandboxShellTempDir(tempDir: string): string {
  ensureAppSandboxTempDir(tempDir);
  const path = claudeTempDir(tempDir);
  ensurePrivateDir(path);
  return path;
}

/** Remove a conversation's sandbox temporary directory, if it has one. */
export function removeAppSandboxTempDir(convId: string): boolean {
  let path: string;
  try {
    path = appSandboxTempDir(convId);
  } catch {
    return false;
  }
  return removePath(path);
}

/** Startup: remove the sandbox temporary directories of conversations that no longer exist. */
export function sweepSandboxTempLeftovers(live: ReadonlySet<string>): number {
  let removed = 0;
  for (const dir of listDirs(sandboxTempRoot())) {
    if (live.has(dir.slice(dir.lastIndexOf("/") + 1))) continue;
    if (removePath(dir)) removed++;
  }
  return removed;
}

function ephemeralWorkspacePath(convId: string): string {
  const root = resolve(ephemeralWorkspaceRoot());
  const path = resolve(root, convId);
  if (dirname(path) !== root || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(convId)) throw new Error(`Invalid conversation id: ${convId}`);
  return path;
}

export function createEphemeralWorkspace(convId: string): string {
  const root = ephemeralWorkspaceRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = ephemeralWorkspacePath(convId);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

/** Where an app conversation's turn runs, or undefined for the usual workspace. Throws when an app cwd is gone. */
export function appTurnWorkingDirectory(convId: string): string | undefined {
  const record = getAppRecord(convId);
  if (!record) return undefined;
  if (record.cwd) {
    let isDirectory = false;
    try { isDirectory = statSync(record.cwd).isDirectory(); } catch { /* missing */ }
    if (!isDirectory) throw new Error(`The app's working directory ${record.cwd} no longer exists`);
    return record.cwd;
  }
  if (record.ephemeralWorkspace) {
    // Never anything but the daemon's own directory for it, recreated if the system cleaned it.
    const path = ephemeralWorkspacePath(convId);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  }
  return undefined;
}

/**
 * Whether an app conversation's app-supplied working directory is gone: the
 * app has finished with the conversation (e.g. removed a job directory), so
 * no turn can run there again.
 */
export function appWorkingDirectoryGone(convId: string): boolean {
  const cwd = getAppRecord(convId)?.cwd;
  if (!cwd) return false;
  try {
    return !statSync(cwd).isDirectory();
  } catch {
    return true;
  }
}

/** The daemon-created working directory of an app conversation, if it has one (never an app cwd). */
export function daemonCreatedAppWorkspace(record: AppConversationRecord): string | undefined {
  if (record.cwd) return undefined;
  if (record.lifetime === "ephemeral") return record.ephemeralWorkspace ? ephemeralWorkspacePath(record.convId) : undefined;
  return conversationWorkspaceDir(record.convId);
}

/**
 * Remove an ended app conversation's daemon-created working directory.
 * An app-supplied cwd is never touched, even if it happens to be the same path.
 */
export function removeAppWorkspace(record: AppConversationRecord): void {
  const path = daemonCreatedAppWorkspace(record);
  if (!path) return;
  const expectedRoot = resolve(record.lifetime === "ephemeral" ? ephemeralWorkspaceRoot() : conversationWorkspacesDir());
  if (dirname(resolve(path)) !== expectedRoot) {
    log("error", `app-workspaces: refusing to remove ${path}: not a daemon workspace`);
    return;
  }
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    log("error", `app-workspaces: could not remove ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ── Claude Code session files ───────────────────────────────────────

function claudeConfigDir(): string {
  return claudeConfigDirOverride ?? (process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude"));
}

/** Claude Code's project directory (transcripts, saved tool output) of a working directory. */
export function claudeProjectDir(cwd: string): string {
  return join(claudeConfigDir(), "projects", claudeProjectDirName(cwd));
}

/** Claude Code's project directory name for a working directory. */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

const SESSION_ID = /^[A-Za-z0-9-]{8,80}$/;

/**
 * Remove Claude Code's files for these sessions: the transcripts (projects/),
 * and the per-session file history, environment and debug log. Projects are
 * shared by every Claude account's configuration directory.
 */
export function removeClaudeSessionFiles(sessions: Iterable<{ sessionId: string; cwd?: string }>): number {
  const config = claudeConfigDir();
  const projects = join(config, "projects");
  let removed = 0;
  let projectDirs: string[] | null = null;
  for (const { sessionId, cwd } of sessions) {
    if (!SESSION_ID.test(sessionId)) continue;
    const candidates = cwd ? [join(projects, claudeProjectDirName(cwd))] : (projectDirs ??= listDirs(projects));
    for (const dir of candidates) {
      for (const path of [join(dir, `${sessionId}.jsonl`), join(dir, sessionId)]) {
        if (removePath(path)) removed++;
      }
    }
    for (const path of [join(config, "file-history", sessionId), join(config, "session-env", sessionId), join(config, "debug", `${sessionId}.txt`)]) {
      if (removePath(path)) removed++;
    }
  }
  return removed;
}

/** Remove Claude Code's project directory for a daemon-created working directory (ephemeral). */
export function removeClaudeProjectDir(cwd: string): boolean {
  return removePath(join(claudeConfigDir(), "projects", claudeProjectDirName(cwd)));
}

function listDirs(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(path, entry.name));
  } catch {
    return [];
  }
}

function removePath(path: string): boolean {
  if (!existsSync(path)) return false;
  return removeEntry(path);
}

function removeEntry(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch (error) {
    log("warn", `app-workspaces: could not remove ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** One inaccessible workspace must not strand its siblings or count as removed. */
function sweepWorkspaces(root: string, kept: ReadonlySet<string>): number {
  let removed = 0;
  try {
    // Never traverse a link in place of the instance's directory.
    if (!lstatSync(root).isDirectory()) return 0;
    let failed = false;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (kept.has(resolve(path))) continue;
      // Include partial handoff files, but count only workspace directories.
      if (!removeEntry(path)) failed = true;
      else if (entry.isDirectory()) removed++;
    }
    if (!failed && kept.size === 0) rmdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log("warn", `app-workspaces: could not sweep ${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return removed;
}

/**
 * Startup: an earlier daemon of this instance that did not shut down left
 * ephemeral conversations' directories and their Claude Code projects behind.
 * `keep`: working directories of the ephemeral conversations a graceful
 * restart handed to this daemon (app-api.ts), left as they are.
 */
export function sweepEphemeralLeftovers(keep: ReadonlySet<string> = new Set()): { workspaces: number; claudeProjects: number } {
  const root = ephemeralWorkspaceRoot();
  const kept = new Set([...keep].map(path => resolve(path)));
  const workspaces = sweepWorkspaces(root, kept);
  const prefix = claudeProjectDirName(resolve(root));
  const keptProjects = new Set([...kept].map(path => claudeProjectDirName(path)));
  let claudeProjects = 0;
  for (const dir of listDirs(join(claudeConfigDir(), "projects"))) {
    const name = dir.slice(dir.lastIndexOf("/") + 1);
    if (keptProjects.has(name)) continue;
    if ((name === prefix || name.startsWith(`${prefix}-`)) && removePath(dir)) claudeProjects++;
  }
  return { workspaces, claudeProjects };
}
