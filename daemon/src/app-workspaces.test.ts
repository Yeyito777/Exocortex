import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appSandboxTempDir, appWorkingDirectoryGone, ensureAppSandboxTempDir, removeAppSandboxTempDir, setAppWorkspaceRootsForTests, sweepEphemeralLeftovers, sweepSandboxTempLeftovers } from "./app-workspaces";
import { registerAppConversation, resetAppRegistryForTests, setAppRegistryPathForTests } from "./app-registry";

let scratch: string;
let root: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "exo-app-ws-")));
  root = join(scratch, "sbx");
  setAppWorkspaceRootsForTests({ sandboxTemp: root, ephemeral: join(scratch, "ephemeral"), claudeConfig: join(scratch, "claude") });
});
afterEach(() => {
  setAppWorkspaceRootsForTests({ sandboxTemp: null, ephemeral: null, claudeConfig: null });
  rmSync(scratch, { recursive: true, force: true });
});

describe("sandbox temporary directories", () => {
  test("one private directory per conversation, removed with it", () => {
    const path = appSandboxTempDir("1796462514234-fzx6xl");
    expect(path).toBe(join(root, "1796462514234-fzx6xl"));
    expect(existsSync(path)).toBe(false);
    ensureAppSandboxTempDir(path);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o700);
    writeFileSync(join(path, "x"), "x");
    expect(ensureAppSandboxTempDir(path)).toBe(path);
    expect(removeAppSandboxTempDir("1796462514234-fzx6xl")).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(removeAppSandboxTempDir("1796462514234-fzx6xl")).toBe(false);
  });

  test("refuses ids that leave the root, and directories it does not own privately", () => {
    expect(() => appSandboxTempDir("../x")).toThrow(/Invalid conversation id/);
    expect(() => ensureAppSandboxTempDir(join(scratch, "elsewhere"))).toThrow(/Not a sandbox temporary directory/);
    // Someone else's symlink, or an open directory, where the directory should be.
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(join(scratch, "target"));
    symlinkSync(join(scratch, "target"), join(root, "conv-link"));
    expect(() => ensureAppSandboxTempDir(join(root, "conv-link"))).toThrow(/not a private directory/);
    mkdirSync(join(root, "conv-open"));
    chmodSync(join(root, "conv-open"), 0o777);
    expect(() => ensureAppSandboxTempDir(join(root, "conv-open"))).toThrow(/not a private directory/);
    chmodSync(root, 0o755);
    expect(() => ensureAppSandboxTempDir(join(root, "conv-new"))).toThrow(/not a private directory/);
  });

  test("startup removes those of conversations that are gone", () => {
    for (const id of ["conv-live", "conv-gone"]) ensureAppSandboxTempDir(appSandboxTempDir(id));
    expect(sweepSandboxTempLeftovers(new Set(["conv-live"]))).toBe(1);
    expect(existsSync(appSandboxTempDir("conv-live"))).toBe(true);
    expect(existsSync(appSandboxTempDir("conv-gone"))).toBe(false);
    rmSync(root, { recursive: true, force: true });
    expect(sweepSandboxTempLeftovers(new Set())).toBe(0);
  });
});

describe("appWorkingDirectoryGone", () => {
  const base = { app: "t", lifetime: "saved" as const, createdAt: 1, lastActivityAt: 1, system: { text: "", base: "none" as never }, builtin: [] as string[], appTools: [] };
  beforeEach(() => setAppRegistryPathForTests(join(scratch, "app-conversations.json")));
  afterEach(() => { resetAppRegistryForTests(); setAppRegistryPathForTests(null); });

  test("true only for an app conversation whose own cwd has been removed", async () => {
    const job = join(scratch, "job");
    mkdirSync(job);
    await registerAppConversation({ ...base, convId: "1796544288894-j7vg4h", cwd: job });
    await registerAppConversation({ ...base, convId: "1796544288894-nocwd1" });
    expect(appWorkingDirectoryGone("1796544288894-j7vg4h")).toBe(false);
    rmSync(job, { recursive: true });
    expect(appWorkingDirectoryGone("1796544288894-j7vg4h")).toBe(true);
    expect(appWorkingDirectoryGone("1796544288894-nocwd1")).toBe(false);
    expect(appWorkingDirectoryGone("not-an-app-conversation")).toBe(false);
  });
});

describe("crashed ephemeral workspace cleanup", () => {
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a denied workspace is not counted and siblings are still swept", () => {
    const ephemeral = join(scratch, "ephemeral");
    const locked = join(ephemeral, "blocked");
    const other = join(ephemeral, "other");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "file"), "x");
    mkdirSync(other);
    writeFileSync(join(ephemeral, "handoff.json.1.tmp"), "partial");
    symlinkSync(join(scratch, "gone"), join(ephemeral, "dangling"));
    chmodSync(locked, 0o500);
    try {
      expect(sweepEphemeralLeftovers()).toEqual({ workspaces: 1, claudeProjects: 0 });
      expect(existsSync(locked)).toBe(true);
      expect(existsSync(other)).toBe(false);
      expect(existsSync(join(ephemeral, "handoff.json.1.tmp"))).toBe(false);
      expect(sweepEphemeralLeftovers().workspaces).toBe(0);
    } finally {
      chmodSync(locked, 0o700);
    }
    expect(sweepEphemeralLeftovers().workspaces).toBe(1);
    expect(existsSync(ephemeral)).toBe(false);
  });
});
