import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appSandboxCanRead, appSandboxDenial, claudeCodeSandboxSettings, claudeTempDir, isWithin, parseAppSandbox, privateRoots, realPathOf, resolveAppSandbox } from "./app-sandbox";

describe("app sandbox specs", () => {
  test("parse: absent or false is none, true the defaults; lists are deduplicated", () => {
    expect(parseAppSandbox(undefined)).toBeUndefined();
    expect(parseAppSandbox(false)).toBeUndefined();
    expect(parseAppSandbox(true)).toEqual({});
    expect(parseAppSandbox({ readOnly: ["a", "a"], network: ["*.example.com", "api.x.org"] })).toEqual({ readOnly: ["a"], network: ["*.example.com", "api.x.org"] });
    expect(parseAppSandbox({ readable: ["/opt/jdk", "/opt/jdk"] })).toEqual({ readable: ["/opt/jdk"] });
    expect(() => parseAppSandbox({ readable: "x" })).toThrow(/sandbox.readable/);
    expect(() => parseAppSandbox({ temp: "x" })).toThrow(/not a sandbox field/);
    expect(() => parseAppSandbox({ hidden: [""] })).toThrow(/sandbox.hidden/);
    expect(() => parseAppSandbox({ network: "yes" })).toThrow(/sandbox.network/);
    expect(() => parseAppSandbox({ writable: Array.from({ length: 65 }, (_, i) => `/d${i}`) })).toThrow(/more than 64/);
  });

  test("resolve: relative to the working directory, symlinks followed, network as domains", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "exo-sandbox-")));
    try {
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "link"));
      expect(realPathOf(join(root, "link", "not", "yet"))).toBe(join(root, "real", "not", "yet"));
      const resolved = resolveAppSandbox({ writable: ["link"], readOnly: ["ref"], network: true }, root);
      expect(resolved).toMatchObject({ writable: [root, join(root, "real")], readOnly: [join(root, "ref")], hidden: [], network: ["*"] });
      expect(resolveAppSandbox({}, root).network).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("containment is by path segment", () => {
    expect(isWithin("/a/b", "/a")).toBe(true);
    expect(isWithin("/a", "/a")).toBe(true);
    expect(isWithin("/ab", "/a")).toBe(false);
    expect(isWithin("/a/..b", "/a")).toBe(true);
    const sandbox = { writable: ["/w"], readOnly: ["/w/ref"], hidden: ["/w/.secret"], network: [] };
    expect(appSandboxDenial(sandbox, "write", "/w/reference.txt", "/w")).toBeNull();
    expect(appSandboxDenial(sandbox, "write", "/w/ref/x", "/w")).toContain("read-only");
    expect(appSandboxDenial(sandbox, "list", "/", "/w")).toContain("would read /w/.secret");
    expect(appSandboxDenial(sandbox, "search", "/", "/w")).toContain("would read /w/.secret");
  });
});

describe("the user's private directories", () => {
  // Made up paths: nothing here touches the disk.
  const sandbox = {
    writable: ["/home/u/job"],
    readOnly: ["/home/u/job/ref"],
    hidden: ["/home/u/job/.key", "/etc/secret"],
    network: [],
    privateRoots: ["/home", "/home/u", "/tmp"],
    readable: ["/home/u/job", "/home/u/job/ref", "/home/u/.gradle/caches", "/tmp/sbx/conv/claude-1000"],
    tempDir: "/tmp/sbx/conv",
  };

  test("unreadable but for the readable paths in them; the most specific path decides", () => {
    expect(appSandboxCanRead(sandbox, "/home/u/.bashrc")).toBe(false);
    expect(appSandboxCanRead(sandbox, "/home/other/notes")).toBe(false);
    expect(appSandboxCanRead(sandbox, "/home/u/job/src/A.java")).toBe(true);
    expect(appSandboxCanRead(sandbox, "/home/u/.gradle/caches/x.jar")).toBe(true);
    expect(appSandboxCanRead(sandbox, "/home/u/.gradle/gradle.properties")).toBe(false);
    expect(appSandboxCanRead(sandbox, "/tmp/claude-1000/other-agent/tasks/b1.output")).toBe(false);
    expect(appSandboxCanRead(sandbox, "/tmp/sbx/conv/claude-1000/scratch.py")).toBe(true);
    expect(appSandboxCanRead(sandbox, "/usr/lib/jvm/java/bin/java")).toBe(true);
    // A sandbox from before private roots existed (an adopted process) read anywhere but hidden.
    expect(appSandboxCanRead({ writable: ["/w"], readOnly: [], hidden: [], network: [] }, "/home/u/.bashrc")).toBe(true);
  });

  test("file tools: reads, searches and listings refused where the shell cannot read either", () => {
    const deny = (access: "read" | "search" | "list" | "write", path: string) => appSandboxDenial(sandbox, access, path, "/home/u/job");
    expect(deny("read", "/home/u/.ssh/id_ed25519")).toContain("private files");
    expect(deny("read", "../.zshrc")).toContain("private files");
    expect(deny("read", "src/A.java")).toBeNull();
    expect(deny("read", ".key")).toContain("is hidden");
    expect(deny("read", "/etc/secret")).toContain("is hidden");
    expect(deny("read", "/etc/hostname")).toBeNull();
    expect(deny("search", "src")).toBeNull();
    expect(deny("search", ".")).toContain("would read /home/u/job/.key");
    expect(deny("list", "/")).toContain("listing / would read");
    expect(deny("search", "/usr/share")).toBeNull();
    expect(deny("search", "/home/u")).toContain("private files");
    // Its own temp directory is writable, the shared one is not.
    expect(deny("write", "/tmp/sbx/conv/claude-1000/scratch.py")).toBeNull();
    expect(deny("write", "/tmp/claude-1000/other-agent/tasks/b1.output")).toContain("can be written");
    expect(deny("write", "/tmp/sbx/conv/claude-host-1000/x")).toContain("can be written");
  });

  test("Claude Code's sandbox gets the same paths", () => {
    expect(claudeCodeSandboxSettings(sandbox).filesystem).toEqual({
      denyWrite: ["/home/u/job/ref"],
      denyRead: ["/home", "/home/u", "/tmp", "/home/u/job/.key", "/etc/secret"],
      allowRead: sandbox.readable,
    });
  });

  test("resolve: home, temp and mounts are private; toolchains, Claude Code's files and its temp directory readable; hidden wins", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "exo-sandbox-home-")));
    try {
      const home = join(root, "home");
      for (const dir of ["job/ref", ".gradle/caches", ".local/lib", ".ssh", "tmp/conv", ".claude/projects/-job"]) mkdirSync(join(home, dir), { recursive: true });
      const job = join(home, "job");
      const resolved = resolveAppSandbox(
        { readOnly: ["ref"], readable: [join(home, ".ssh", "known_hosts"), "/opt/sdk"], hidden: [join(home, ".ssh")] },
        job,
        { home, tempDir: join(home, "tmp", "conv"), claudeProjectDir: join(home, ".claude", "projects", "-job") },
      );
      expect(resolved.privateRoots).toContain(home);
      expect(resolved.privateRoots).toContain(realPathOf(tmpdir()));
      expect(resolved.privateRoots).not.toContain("/");
      expect(resolved.tempDir).toBe(join(home, "tmp", "conv"));
      expect(resolved.readable).toEqual([
        job,
        join(job, "ref"),
        "/opt/sdk",
        join(home, ".gradle", "caches"),
        join(home, ".local", "lib"),
        join(home, ".claude", "projects", "-job"),
        claudeTempDir(join(home, "tmp", "conv")),
      ]);
      expect(privateRoots("/")).not.toContain("/");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
