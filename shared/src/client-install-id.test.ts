import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INSTALL_ID_PATTERN, loadInstallId } from "./client-install-id";

const dirs: string[] = [];
function emptyId(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), "client-install-"));
  dirs.push(dir);
  const path = join(dir, "client-install-id");
  fs.writeFileSync(path, "");
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("two starts that both saw a missing id keep the first one published", () => {
  const path = emptyId();
  fs.unlinkSync(path);
  const announced: (string | null)[] = [];
  const read = spyOn(fs, "readFileSync").mockImplementationOnce(() => {
    read.mockRestore();
    announced.push(loadInstallId(path));
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  });
  try {
    const id = loadInstallId(path);
    expect(id).toMatch(INSTALL_ID_PATTERN);
    expect(announced).toEqual([id]);
    expect(fs.readFileSync(path, "utf8").trim()).toBe(id!);
  } finally {
    read.mockRestore();
  }
});

test("two starts that both see an empty id on the final check cannot overwrite each other", () => {
  const path = emptyId();
  const rename = fs.renameSync;
  const announced: (string | null)[] = [];
  // Suspend between checking the damaged file and promoting its replacement.
  const probe = spyOn(fs, "renameSync").mockImplementation((source, dest) => {
    if (dest === path) {
      probe.mockRestore();
      announced.push(loadInstallId(path));
    }
    rename(source, dest);
  });
  try {
    const id = loadInstallId(path);
    expect(id).toMatch(INSTALL_ID_PATTERN);
    expect(announced).toEqual([id]);
    expect(fs.readFileSync(path, "utf8").trim()).toBe(id!);
    expect(fs.readdirSync(dirname(path))).toEqual(["client-install-id"]);
  } finally {
    probe.mockRestore();
  }
});

test("repairs an invalid id on filesystems without hard links", () => {
  const path = emptyId();
  fs.writeFileSync(path, "invalid id");
  const link = spyOn(fs, "linkSync").mockImplementation(() => {
    throw Object.assign(new Error("unsupported"), { code: "EPERM" });
  });
  try {
    const id = loadInstallId(path);
    expect(id).toMatch(INSTALL_ID_PATTERN);
    expect(fs.readFileSync(path, "utf8").trim()).toBe(id!);
  } finally {
    link.mockRestore();
  }
});

test("a new start finishes a candidate left behind by an interrupted repair", () => {
  const path = emptyId();
  const pending = `${path}.pending`;
  const candidate = "abcdef0123456789";
  fs.mkdirSync(pending);
  fs.writeFileSync(join(pending, candidate), candidate + "\n");
  expect(loadInstallId(path)).toBe(candidate);
  expect(fs.readdirSync(dirname(path))).toEqual(["client-install-id"]);
});

test("an unreadable install id is never replaced", () => {
  const path = emptyId();
  fs.writeFileSync(path, "already-good");
  const read = spyOn(fs, "readFileSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("unavailable"), { code: "EIO" });
  });
  try {
    expect(loadInstallId(path)).toBeNull();
    expect(fs.readFileSync(path, "utf8")).toBe("already-good");
  } finally {
    read.mockRestore();
  }
});
