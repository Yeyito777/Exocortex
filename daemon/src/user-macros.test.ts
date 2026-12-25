import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname } from "path";
import { deleteUserMacro, listUserMacros, saveUserMacro, userMacrosPath } from "./user-macros";

afterEach(() => rmSync(userMacrosPath(), { force: true }));

describe("user macro storage", () => {
  test("bootstrap and edits do not wait on synchronous macro file operations", async () => {
    const probes = [
      spyOn(fs, "existsSync"), spyOn(fs, "readFileSync"), spyOn(fs, "mkdirSync"),
      spyOn(fs, "writeFileSync"), spyOn(fs, "renameSync"),
    ];
    try {
      await saveUserMacro({ name: "/one", expansion: "1" });
      expect(await listUserMacros()).toHaveLength(1);
      await deleteUserMacro("/one");
      const path = userMacrosPath();
      for (const probe of probes) {
        expect(probe.mock.calls.some(([file]) => file === dirname(path) || String(file).startsWith(path))).toBe(false);
      }
    } finally {
      for (const probe of probes) probe.mockRestore();
    }
  });

  test("overlapping edits and bootstrap reads retain request order across a rejected edit", async () => {
    const first = { name: "/a", expansion: "A" };
    const second = { name: "/b", expansion: "B" };
    const results = await Promise.allSettled([
      saveUserMacro(first),
      saveUserMacro(first, { create: true }),
      saveUserMacro(second),
      listUserMacros(),
      deleteUserMacro(first.name),
    ]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled"]);
    expect(results[3]).toMatchObject({ value: [first, second] });
    expect(await listUserMacros()).toEqual([second]);
  });

  test("round-trips through config/macros.json, sorted, without temp files", async () => {
    expect(await listUserMacros()).toEqual([]);
    expect(await saveUserMacro({ name: "/zeta", expansion: "Z" }, { create: true })).toMatchObject({ replaced: false });
    await saveUserMacro({ name: "/alpha", expansion: "first\nsecond", description: "Two lines" }, { create: true });
    const expected = [
      { name: "/alpha", expansion: "first\nsecond", description: "Two lines" },
      { name: "/zeta", expansion: "Z" },
    ];
    expect(await listUserMacros()).toEqual(expected);
    expect(JSON.parse(readFileSync(userMacrosPath(), "utf8"))).toEqual({ version: 1, macros: expected });
    expect(readdirSync(dirname(userMacrosPath())).filter(name => name.includes("macros.json."))).toEqual([]);
  });

  test("create refuses to replace; a plain save updates in place", async () => {
    await saveUserMacro({ name: "/go-now", expansion: "one" }, { create: true });
    await expect(saveUserMacro({ name: "/go-now", expansion: "two" }, { create: true })).rejects.toThrow("already exists");
    expect(await saveUserMacro({ name: "/go-now", expansion: "two" })).toMatchObject({ replaced: true });
    expect(await listUserMacros()).toEqual([{ name: "/go-now", expansion: "two" }]);
  });

  test("delete returns the removed macro and refuses unknown names", async () => {
    await saveUserMacro({ name: "/a", expansion: "A" }, { create: true });
    await saveUserMacro({ name: "/b", expansion: "B" }, { create: true });
    expect(await deleteUserMacro("/a")).toEqual({ macro: { name: "/a", expansion: "A" }, macros: [{ name: "/b", expansion: "B" }] });
    await expect(deleteUserMacro("/a")).rejects.toThrow("No macro named /a");
    await expect(deleteUserMacro("not a name")).rejects.toThrow("Invalid macro name");
    expect(await listUserMacros()).toEqual([{ name: "/b", expansion: "B" }]);
  });

  test("invalid input never touches the file", async () => {
    await expect(saveUserMacro({ name: "/bad name", expansion: "x" })).rejects.toThrow("spaces");
    await expect(saveUserMacro({ name: "/empty", expansion: "  " })).rejects.toThrow("needs some text");
    expect(existsSync(userMacrosPath())).toBe(false);
  });

  test("a hand-broken file is reported, not overwritten", async () => {
    writeFileSync(userMacrosPath(), "{ not json");
    expect(await listUserMacros()).toEqual([]);
    await expect(saveUserMacro({ name: "/x", expansion: "x" })).rejects.toThrow("not valid JSON");
    expect(readFileSync(userMacrosPath(), "utf8")).toBe("{ not json");
  });

  test("hand-edited files may be a bare list and skip invalid entries", async () => {
    writeFileSync(userMacrosPath(), JSON.stringify([{ name: "/ok", expansion: "fine" }, { name: "nope", expansion: "x" }]));
    expect(await listUserMacros()).toEqual([{ name: "/ok", expansion: "fine" }]);
  });
});
