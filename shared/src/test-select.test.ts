import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { select, type Change, type Tree } from "../../scripts/dev/test-select";

const modulePath = "shared/src/wire.ts";
const before = `export interface Wire { text: string }
  export { send } from "./transport";`;
const edited = before.replace("text: string", "text: string; stale?: boolean");
const sources: Record<string, string> = {
  [modulePath]: edited,
  "shared/src/transport.ts": "export const send = () => 1;",
  "shared/src/wire.test.ts": 'import {send} from "./wire"; send();',
  "daemon/src/use.ts": 'import {send} from "../../shared/src/wire"; send();',
  "daemon/src/use.test.ts": 'import "./use";',
  "daemon/src/list.test.ts": 'readdirSync("../../shared/src");',
  "daemon/src/read.test.ts": 'Bun.file("../../shared/src/wire.ts");',
  "tui/src/type.ts": 'import type {Wire} from "../../shared/src/wire"; export type Message = Wire;',
};
const changed = (previous: string): Change => ({ path: modulePath, status: "M", previous });
const check = (...changes: Change[]) => select(changes, {
  files: Object.keys(sources),
  read: (path) => sources[path] ?? "",
});

test("erased TS edits keep the typechecks and source readers without running runtime consumers", () => {
  const result = check(changed(before));
  expect(result.typecheck).toEqual(["shared", "daemon", "tui"]);
  expect(result.suites).toEqual({ shared: [], daemon: ["src/list.test.ts", "src/read.test.ts"], tui: [] });
  expect(result.why.join(" ")).toContain("unchanged JavaScript");
});

test("a second runtime edit still flows through a module whose types changed", () => {
  const result = check(changed(before), { status: "M", path: "shared/src/transport.ts", previous: "export const send = () => 0;" });
  expect(result.suites.shared).toEqual(["src/wire.test.ts"]);
  expect(result.suites.daemon).toEqual(["src/list.test.ts", "src/read.test.ts", "src/use.test.ts"]);
});

test("real runtime changes, doubtful transforms, new files and test edits still run", () => {
  for (const change of [changed(before + "\nvoid send();"), changed("export interface {"), { status: "A", path: modulePath }]) {
    const result = check(change);
    expect(result.suites.shared).toEqual(["src/wire.test.ts"]);
    expect(result.suites.daemon).toContain("src/use.test.ts");
  }
  const path = "shared/src/wire.test.ts";
  expect(check({ path, status: "M", previous: sources[path] + "\n// comment" }).suites.shared).toEqual(["src/wire.test.ts"]);
});

test("reused scans follow edits, path resolution, workspace exports and raw readers", () => {
  const root = mkdtempSync(join(tmpdir(), "selector-"));
  try {
    const scanCache = join(root, "scans");
    const files: Record<string, string> = {
      ...sources,
      "shared/package.json": JSON.stringify({ name: "@project/shared", exports: { "./pkg": "./src/other.ts" } }),
      "shared/src/other.ts": "export const send = () => 1;",
      "daemon/src/pkg.test.ts": 'import "@project/shared/pkg"; // never persist this comment',
      "tui/src/check.test.ts": 'import "./other";',
      "tui/src/other.ts": "export const v = 1;",
    };
    const run = (...changes: Change[]) => {
      const tree: Tree = { files: Object.keys(files), read: p => files[p] ?? "" };
      const cold = select(changes, tree);
      expect(select(changes, { ...tree, scanCache })).toEqual(cold);
      return cold.suites;
    };
    const edit = changed("export const x = 1;");
    expect(run(edit).tui).toEqual([]);
    expect(readFileSync(scanCache, "utf8")).not.toContain("never persist this comment");
    expect(run(changed(before)).daemon).toContain("src/read.test.ts");
    files["tui/src/check.test.ts"] = 'import "../../shared/src/wire";';
    expect(run(edit).tui).toEqual(["src/check.test.ts"]);
    files["tui/src/check.test.ts"] = 'import "../../shared/src/else";'; // same byte length
    expect(run(edit).tui).toEqual([]);
    files["tui/src/check.test.ts"] = 'import "./future";';
    run(edit);
    files["tui/src/future.ts"] = 'import "../../shared/src/wire";';
    expect(run(edit).tui).toEqual(["src/check.test.ts"]);
    files["shared/package.json"] = files["shared/package.json"].replace("other", "wire");
    expect(run(edit).daemon).toContain("src/pkg.test.ts");
    writeFileSync(scanCache, "{broken");
    expect(run(edit).daemon).toContain("src/pkg.test.ts");
    files["tui/src/future.ts"] = 'import "unfinished';
    run(edit);
    run(edit);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
