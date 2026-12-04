import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appSandboxDenial, isWithin, parseAppSandbox, realPathOf, resolveAppSandbox } from "./app-sandbox";

describe("app sandbox specs", () => {
  test("parse: absent or false is none, true the defaults; lists are deduplicated", () => {
    expect(parseAppSandbox(undefined)).toBeUndefined();
    expect(parseAppSandbox(false)).toBeUndefined();
    expect(parseAppSandbox(true)).toEqual({});
    expect(parseAppSandbox({ readOnly: ["a", "a"], network: ["*.example.com", "api.x.org"] })).toEqual({ readOnly: ["a"], network: ["*.example.com", "api.x.org"] });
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
      expect(resolved).toEqual({ writable: [root, join(root, "real")], readOnly: [join(root, "ref")], hidden: [], network: ["*"] });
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
    expect(appSandboxDenial(sandbox, "list", "/", "/w")).toBeNull();
    expect(appSandboxDenial(sandbox, "search", "/", "/w")).toContain("hidden");
  });
});
