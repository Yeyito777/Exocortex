import { describe, expect, test } from "bun:test";
import { parseLocalFileLinkTarget } from "./file-links";

describe("parseLocalFileLinkTarget", () => {
  test("decodes relative paths and local file URLs while preserving host-relative forms", () => {
    expect(parseLocalFileLinkTarget("reports/result%20one.md")).toBe("reports/result one.md");
    expect(parseLocalFileLinkTarget("~/notes.md")).toBe("~/notes.md");
    expect(parseLocalFileLinkTarget("file:///tmp/result%20one.md")).toBe("/tmp/result one.md");
    expect(parseLocalFileLinkTarget("file://localhost/tmp/result%20one.md")).toBe("/tmp/result one.md");
  });

  test("opens the file behind a sandbox link", () => {
    expect(parseLocalFileLinkTarget("sandbox:/mnt/data/final%20report.pdf")).toBe("/mnt/data/final report.pdf");
    expect(parseLocalFileLinkTarget("sandbox:/mnt/data/page.html#skip")).toBe("/mnt/data/page.html");
  });

  test("opens the file behind a link to a section or line", () => {
    expect(parseLocalFileLinkTarget("notes/reflection.md#jump-spacing")).toBe("notes/reflection.md");
    expect(parseLocalFileLinkTarget("file:///tmp/notes.md#section")).toBe("/tmp/notes.md");
    expect(parseLocalFileLinkTarget("/src/main.rs:12")).toBe("/src/main.rs");
    expect(parseLocalFileLinkTarget("main.rs:12:3")).toBe("main.rs");
    expect(parseLocalFileLinkTarget("notes/C#notes.md")).toBe("notes/C#notes.md");
    expect(parseLocalFileLinkTarget("issue%23section")).toBe("issue#section");
  });

  test("rejects unsupported schemes, remote URLs, network paths, and controls", () => {
    for (const target of [
      "",
      "#section",
      "//server/share",
      "https://example.com/a.md",
      "javascript:notes.md",
      "file://remote/tmp/notes.md",
      "file:///tmp/notes.md?download=1",
      "sandbox:notes.md",
      "sandbox://remote/notes.md",
      "localhost:8080",
      "notes%00.md",
      "notes%0A.md",
      "notes\n.md",
      "%2F%2Fserver%2Fshare",
      "%68ttp:notes.md",
    ]) {
      expect(parseLocalFileLinkTarget(target)).toBeNull();
    }
  });

  test("rejects malformed percent escapes and empty decoded paths", () => {
    expect(parseLocalFileLinkTarget("notes%ZZ.md")).toBeNull();
    expect(parseLocalFileLinkTarget("%20%20")).toBeNull();
  });
});
