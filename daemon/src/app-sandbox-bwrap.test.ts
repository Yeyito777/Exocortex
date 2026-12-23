import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer as createTcpServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAppSandbox, claudeTempDir, checkAppSandboxSurface, type ResolvedAppSandbox } from "./app-sandbox";
import { bwrapMountArgs, sandboxedShell, seccompProgram } from "./app-sandbox-bwrap";
import { appSandboxTempDir, setAppWorkspaceRootsForTests } from "./app-workspaces";
import { execCommand, unifiedExecInternalsForTest } from "./tools/unified-exec";
import { buildExecutor } from "./tools/registry";
import type { ToolExecutionContext } from "./tools/types";

const linuxWithBwrap = process.platform === "linux" && Boolean(Bun.which("bwrap"));

describe("seccomp filter", () => {
  test("x64 and arm64 programs are whole instructions; other architectures are refused", () => {
    expect(seccompProgram("x64").length % 8).toBe(0);
    expect(seccompProgram("arm64").length % 8).toBe(0);
    expect(() => seccompProgram("ia32")).toThrow(/no seccomp filter/);
  });
});

describe("sandbox surface", () => {
  test("daemon-run providers need Linux, bwrap and no domain list; gemini is refused", () => {
    const linux = { platform: "linux" as const, bwrap: "/usr/bin/bwrap" };
    expect(() => checkAppSandboxSurface(["bash"], "openai", {}, linux)).not.toThrow();
    expect(() => checkAppSandboxSurface(["bash"], "deepseek", { network: true }, linux)).not.toThrow();
    expect(() => checkAppSandboxSurface(["bash"], "openai", { network: ["a.example.com"] }, linux)).toThrow(/list of domains/);
    expect(() => checkAppSandboxSurface(["bash"], "openai", {}, { platform: "darwin" })).toThrow(/needs Linux/);
    expect(() => checkAppSandboxSurface(["bash"], "openai", {}, { platform: "linux", bwrap: null })).toThrow(/bubblewrap/);
    expect(() => checkAppSandboxSurface(["bash"], "gemini", {}, linux)).toThrow(/not available on gemini/);
    expect(() => checkAppSandboxSurface(["bash"], "anthropic", { network: ["a.example.com"] }, { platform: "darwin" })).not.toThrow();
    expect(() => checkAppSandboxSurface(["bash", "chrono"], "openai", {}, linux)).toThrow(/chrono is not available/);
  });
});

describe.skipIf(!linuxWithBwrap)("sandboxed shell and file tools (bubblewrap)", () => {
  let root: string;
  let home: string;
  let job: string;
  let sandbox: ResolvedAppSandbox;
  let open: ResolvedAppSandbox;
  let tcp: Server;
  let tcpPort = 0;
  let unix: Server;
  const convId = `sbx-test-${process.pid}`;
  const context = (sbx: ResolvedAppSandbox): ToolExecutionContext => ({ conversationId: convId, provider: "openai", cwd: job, sandbox: sbx });
  const run = async (cmd: string, sbx = sandbox) => {
    const result = await execCommand.execute({ cmd, shell: "/bin/bash", yield_time_ms: 20_000 }, context(sbx));
    return { ...result, body: JSON.parse(result.output.startsWith("{") ? result.output : "{}") as { output?: string; exit_code?: number } };
  };

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "exo-bwrap-")));
    home = join(root, "home");
    job = join(home, "job");
    mkdirSync(join(job, "hidden"), { recursive: true });
    mkdirSync(join(job, "ref"));
    mkdirSync(join(home, "cache"));
    writeFileSync(join(home, "secret.txt"), "HOME-SECRET");
    writeFileSync(join(job, "hidden", "key"), "HIDDEN-SECRET");
    writeFileSync(join(job, "ref", "a.txt"), "reference");
    writeFileSync(join(home, "cache", "lib.txt"), "cached");
    symlinkSync(join(home, "secret.txt"), join(job, "link"));
    setAppWorkspaceRootsForTests({ sandboxTemp: join(root, "sbx") });
    const spec = { readOnly: ["ref"], hidden: ["hidden"], readable: [join(home, "cache")], network: false };
    sandbox = resolveAppSandbox(spec, job, { home, tempDir: appSandboxTempDir(convId) });
    open = resolveAppSandbox({ ...spec, network: true }, job, { home, tempDir: appSandboxTempDir(convId) });
    tcp = createTcpServer(socket => socket.end("HOST-TCP\n"));
    await new Promise<void>(resolve => tcp.listen(0, "127.0.0.1", resolve));
    tcpPort = (tcp.address() as { port: number }).port;
    // A Unix socket in the writable working directory, like the daemon's.
    unix = createTcpServer(socket => socket.end("HOST-UNIX\n"));
    await new Promise<void>(resolve => unix.listen(join(job, "daemon.sock"), resolve));
  });

  afterAll(async () => {
    unifiedExecInternalsForTest.stopAll();
    tcp?.close();
    unix?.close();
    setAppWorkspaceRootsForTests({ sandboxTemp: null });
    rmSync(root, { recursive: true, force: true });
  });

  test("the mount plan: private roots read-only and empty, hidden paths over writable ones", () => {
    const args = bwrapMountArgs(sandbox).join(" ");
    expect(args).toContain(`--tmpfs ${home}`);
    expect(args).toContain(`--remount-ro ${home}`);
    expect(args).toContain(`--bind ${job} ${job}`);
    expect(args).toContain(`--ro-bind ${join(job, "ref")} ${join(job, "ref")}`);
    expect(args).toContain(`--tmpfs ${join(job, "hidden")}`);
    expect(args.indexOf(`--bind ${job} `)).toBeLessThan(args.indexOf(`--tmpfs ${join(job, "hidden")}`));
  });

  test("reads: the working directory and readable paths, never the home directory or a hidden path", async () => {
    const result = await run(`cat ref/a.txt; cat ${join(home, "cache", "lib.txt")}; cat ${join(home, "secret.txt")}; cat link; cat hidden/key; echo; ls ${home}`);
    expect(result.body.output).toContain("reference");
    expect(result.body.output).toContain("cached");
    expect(result.body.output).not.toContain("HOME-SECRET");
    expect(result.body.output).not.toContain("HIDDEN-SECRET");
    expect(result.body.output).not.toMatch(/^secret\.txt$/m);
    expect(result.body.output).toMatch(/^cache\njob$/m);
  });

  test("writes: only the working directory and $TMPDIR", async () => {
    const result = await run(`echo ok > made.txt; echo x > ref/b.txt; echo x > ${join(home, "out.txt")}; echo x > hidden/new; echo x > /usr/exo-sbx-test; echo t > "$TMPDIR/t.txt"; echo "tmp=$TMPDIR"`);
    expect(readFileSync(join(job, "made.txt"), "utf8")).toBe("ok\n");
    expect(existsSync(join(job, "ref", "b.txt"))).toBe(false);
    expect(existsSync(join(home, "out.txt"))).toBe(false);
    expect(existsSync(join(job, "hidden", "new"))).toBe(false);
    expect(existsSync("/usr/exo-sbx-test")).toBe(false);
    const shellTemp = claudeTempDir(appSandboxTempDir(convId));
    expect(result.body.output).toContain(`tmp=${shellTemp}`);
    expect(readFileSync(join(shellTemp, "t.txt"), "utf8")).toBe("t\n");
  });

  test("network false: no connection, even to the host's loopback; network true: connects", async () => {
    const blocked = await run(`exec 3<>/dev/tcp/127.0.0.1/${tcpPort} && head -1 <&3; echo "exit=$?"`);
    expect(blocked.body.output).not.toContain("HOST-TCP");
    const allowed = await run(`exec 3<>/dev/tcp/127.0.0.1/${tcpPort} && head -1 <&3`, open);
    expect(allowed.body.output).toContain("HOST-TCP");
  });

  test("Unix sockets: the daemon's socket is unreachable though visible", async () => {
    const script = `import socket; s=socket.socket(socket.AF_UNIX); s.connect(${JSON.stringify(join(job, "daemon.sock"))}); print(s.recv(64))`;
    const result = await run(`test -S daemon.sock && echo visible; python3 -c '${script}' 2>&1; socat - UNIX-CONNECT:daemon.sock 2>&1`, open);
    expect(result.body.output).toContain("visible");
    expect(result.body.output).toContain("PermissionError");
    expect(result.body.output).not.toContain("HOST-UNIX");
  });

  test("processes: the daemon's own are out of sight; Exocortex's variables are not passed", async () => {
    const result = await run(`test -e /proc/${process.pid} && echo seen; env | grep -c '^EXOCORTEX_' ; true`);
    expect(result.body.output).not.toContain("seen");
    expect(result.body.output?.trim().split("\n").at(-1)).toBe("0");
  });

  test("fails closed without bwrap", () => {
    const path = process.env.PATH;
    process.env.PATH = join(root, "nothing-here");
    try {
      expect(() => sandboxedShell(sandbox, job, {})).toThrow(/bubblewrap/);
    } finally {
      process.env.PATH = path;
    }
  });

  test("file tools: the same refusals as Claude's", async () => {
    const execute = buildExecutor(context(sandbox), ["read", "apply_patch", "grep", "glob", "view_image"]);
    const call = (name: string, input: Record<string, unknown>) => execute([{ id: name, name, input }]).then(([result]) => result!);
    expect((await call("read", { file_path: "hidden/key" })).output).toMatch(/is hidden/);
    expect((await call("read", { file_path: join(home, "secret.txt") })).output).toMatch(/private files/);
    expect((await call("read", { file_path: "link" })).output).toMatch(/private files/);
    const outside = await call("apply_patch", { input: `*** Begin Patch\n*** Add File: ${join(home, "x.txt")}\n+x\n*** End Patch\n` });
    expect(outside.output).toMatch(/only .* can be written/);
    expect(existsSync(join(home, "x.txt"))).toBe(false);
    expect((await call("apply_patch", { input: "*** Begin Patch\n*** Add File: ref/y.txt\n+y\n*** End Patch\n" })).output).toMatch(/is read-only/);
    expect((await call("grep", { pattern: "SECRET", path: home })).output).toMatch(/private files|would read/);
    expect((await call("grep", { pattern: "SECRET" })).output).toMatch(/would read .*hidden/);
    expect((await call("glob", { pattern: "**/*", follow_symlinks: true })).output).toMatch(/follow_symlinks/);
    const inside = await call("read", { file_path: "ref/a.txt" });
    expect(inside.isError).toBeFalsy();
    expect(inside.output).toContain("reference");
  });
});
