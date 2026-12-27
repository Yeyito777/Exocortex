import { expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("commit selection resolves workspace imports from the recorded package exports", () => {
  const root = mkdtempSync(join(tmpdir(), "selector-git-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const run = (...args: string[]) => {
    const result = Bun.spawnSync(args, { cwd: root, env, stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  };
  try {
    for (const dir of ["shared/src", "daemon/src", "scripts/dev"]) mkdirSync(join(root, dir), { recursive: true });
    const script = "scripts/dev/test-select.ts";
    cpSync(join(import.meta.dir, "../..", script), join(root, script));
    const write = (path: string, text: string) => writeFileSync(join(root, path), text);
    write("shared/package.json", JSON.stringify({ name: "@project/shared", exports: { "./wire": "./src/wire.ts" } }));
    write(modulePath, "export const value = 1;");
    write("daemon/src/use.test.ts", 'import "@project/shared/wire";');
    run("git", "init", "-q");
    const commit = () => {
      run("git", "add", ".");
      run("git", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "fixture");
    };
    commit();
    write(modulePath, "export const value = 2;");
    commit();
    write("shared/package.json", "{}"); // The current checkout is different.
    const result = JSON.parse(run(process.execPath, script, "--commit", "HEAD", "--json"));
    expect(result.suites.daemon).toEqual(["src/use.test.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

test("retiring a test keeps importers and source or directory readers without running every suite", () => {
  const old = "daemon/src/retired/case.test.ts";
  const files: Record<string, string> = {
    "daemon/src/importer.ts": 'import "./retired/case.test";',
    "daemon/src/uses.test.ts": 'import "./importer";',
    "shared/src/raw.test.ts": 'Bun.file("../../daemon/src/retired/case.test.ts");',
    "shared/src/list.test.ts": 'readdirSync("../../daemon/src/retired");',
    "shared/src/other.test.ts": 'expect(1).toBe(1);',
    "tui/src/new.test.ts": 'expect(2).toBe(2);',
  };
  for (const unstaged of [false, true]) {
    const tree: Tree = {
      // ls-files --cached still lists a deletion until git add.
      files: [...Object.keys(files), ...(unstaged ? [old] : [])],
      read: path => files[path] ?? "",
    };
    const deleted = select([{ status: "D", path: old }], tree);
    expect(deleted.all).toBeUndefined();
    expect(deleted.suites).toEqual({
      daemon: ["src/uses.test.ts"], shared: ["src/list.test.ts", "src/raw.test.ts"], tui: [],
    });
    expect(deleted.typecheck).toEqual(["daemon"]);
    const moved = select([{ status: "R100", path: "tui/src/new.test.ts", from: old }], tree);
    expect(moved.all).toBeUndefined();
    expect(moved.suites).toEqual({ ...deleted.suites, tui: ["src/new.test.ts"] });
    expect(moved.typecheck).toEqual(["daemon", "tui"]);
  }
});

test("deleting production code or moving test configuration still runs everything", () => {
  expect(check({ status: "D", path: modulePath }).all).toContain(modulePath);
  expect(check({ status: "R078", from: "test/setup.ts", path: "docs/setup.ts" }).all).toContain("test/setup.ts");
  expect(check({ status: "R100", from: "shared/package.json", path: "docs/template" }).all).toContain("shared/package.json");
});

test("a test recreated as an untracked file at the old name still runs", () => {
  const old = "shared/src/wire.test.ts";
  const replacement = select([{ status: "R100", path: "shared/src/moved.test.ts", from: old }, { status: "A", path: old }], {
    files: [old, "shared/src/moved.test.ts"], read: () => 'test("ok", () => {});',
  });
  expect(replacement.suites.shared).toEqual(["src/moved.test.ts", "src/wire.test.ts"]);
});

test("displaying a daemon source path does not make the TUI a reader of the daemon directory", () => {
  const path = "daemon/src/row.ts";
  const files: Record<string, string> = {
    [path]: "export type Row = number;",
    "tui/src/instructions/tools.ts": readFileSync(join(import.meta.dir, "../../tui/src/instructions/tools.ts"), "utf8"),
    "tui/src/labels.test.ts": 'import "./instructions/tools";',
    "tui/src/sources.test.ts": 'readdirSync("../../daemon/src");',
  };
  const tree: Tree = { files: Object.keys(files), read: file => files[file] ?? "" };
  for (const edit of [
    { status: "M", path, previous: "export type Row = string;" },
    { status: "D", path: "daemon/src/old.test.ts" },
  ]) {
    const result = select([edit], tree);
    expect(result.all).toBeUndefined();
    expect(result.suites.tui).toEqual(["src/sources.test.ts"]);
    expect(result.typecheck).toContain("daemon");
  }
});

test("initial state and viewport coordinates need no chat reflow code", () => {
  const modules = ["tui/src/state.ts", "tui/src/historycursor.ts", "tui/src/historymotions.ts", "tui/src/historypagination.ts",
    "tui/src/historysurface.ts", "tui/src/conversationscroll/chat.ts", "tui/src/conversationscroll/position.ts",
    "tui/src/chatscroll.ts", "tui/src/viewportscroll.ts", "tui/src/sidebar.ts", "tui/src/vim/index.ts"];
  const files: Record<string, string> = {};
  for (const file of modules) files[file] = readFileSync(join(import.meta.dir, "../..", file), "utf8");
  const light = ["state", "historypagination", "historysurface", "conversationscroll/chat", "conversationscroll/position"];
  files["tui/src/coordinates.test.ts"] = light.map(name => `import "./${name}";`).join("\n");
  files["tui/src/layout.test.ts"] = 'import "./chatscroll"; import "./historycursor";';
  const tree: Tree = { files: Object.keys(files), read: file => files[file] ?? "" };
  for (const path of ["chatscroll", "historycursor", "sidebar", "vim/index"]) {
    const result = select([{ status: "M", path: `tui/src/${path}.ts` }], tree);
    expect(result.suites.tui).not.toContain("src/coordinates.test.ts");
    if (path === "chatscroll" || path === "historycursor") expect(result.suites.tui).toContain("src/layout.test.ts");
  }
  const moved = select([{ status: "M", path: "tui/src/viewportscroll.ts" }], tree);
  expect(moved.suites.tui).toEqual(["src/coordinates.test.ts", "src/layout.test.ts"]);
});

test("the socket client can copy cached pages without pulling in TUI event handling", () => {
  const files: Record<string, string> = {};
  for (const file of ["tui/src/client.ts", "tui/src/viewcache.ts", "tui/src/history-cache.ts", "tui/src/shownentries.ts",
    "tui/src/cachedopen.ts", "tui/src/events/conversations.ts"]) {
    files[file] = readFileSync(join(import.meta.dir, "../..", file), "utf8");
  }
  files["daemon/src/transport.test.ts"] = 'import "../../tui/src/client";';
  files["tui/src/open.test.ts"] = 'import "./cachedopen";';
  const tree: Tree = { files: Object.keys(files), read: file => files[file] ?? "" };
  const changed = (path: string) => select([{ status: "M", path: `tui/src/${path}.ts` }], tree).suites;
  for (const path of ["cachedopen", "events/conversations"]) {
    expect(changed(path).daemon).toEqual([]);
    expect(changed(path).tui).toContain("src/open.test.ts");
  }
  const copies = changed("shownentries");
  expect(copies.daemon).toContain("src/transport.test.ts");
  expect(copies.tui).toContain("src/open.test.ts");
});

test("wrapping the chat and instructions does not load the completion menu", () => {
  const files: Record<string, string> = {};
  for (const file of ["chat", "chatlayout", "instructions/editor", "instructions/tools", "promptline", "promptrows", "autocomplete"]) {
    const path = `tui/src/${file}.ts`;
    files[path] = readFileSync(join(import.meta.dir, "../..", path), "utf8");
  }
  files["tui/src/rows.test.ts"] = 'import "./chatlayout"; import "./instructions/editor"; import "./instructions/tools";';
  files["tui/src/keys.test.ts"] = 'import "./chat";';
  const tree: Tree = { files: Object.keys(files), read: file => files[file] ?? "" };
  expect(select([{ status: "M", path: "tui/src/promptrows.ts" }], tree).suites.tui).toEqual(["src/keys.test.ts", "src/rows.test.ts"]);
  expect(select([{ status: "M", path: "tui/src/autocomplete.ts" }], tree).suites.tui).toEqual(["src/keys.test.ts"]);
});

test("the worker import check follows existing and newly discovered sibling workers", () => {
  const checker = "daemon/src/discovery.test.ts";
  const files: Record<string, string> = {
    [checker]: 'function isCode(f) { return f.endsWith(".ts"); } readdirSync(import.meta.dir).filter(file => file.endsWith("-worker.ts"));',
    "daemon/src/current-worker.ts": 'import "./in-worker";',
    "daemon/src/in-worker.ts": "export const value = 1;",
    "daemon/src/next-worker.ts": "export const load = 123;",
    "daemon/src/other.ts": "export const unrelated = 0;",
    "daemon/src/nested/other-worker.ts": "export const nested = 100;",
  };
  const tree: Tree = { files: Object.keys(files), read: path => files[path] ?? "" };
  const selected = (name: string, status = "M") => select([{ path: "daemon/src/" + name, status }], tree).suites.daemon;
  expect(selected("current-worker.ts")).toEqual(["src/discovery.test.ts"]);
  expect(selected("in-worker.ts")).toEqual(["src/discovery.test.ts"]);
  expect(selected("next-worker.ts", "A")).toEqual(["src/discovery.test.ts"]);
  expect(selected("other.ts")).toEqual([]);
  expect(selected("nested/other-worker.ts")).toEqual([]);
});

test("a standalone turn does not reach the daemon CLI through the restart finalizer", () => {
  const files: Record<string, string> = {};
  for (const file of ["daemon/src/orchestrator.ts", "daemon/src/requested-restart.ts", "daemon/src/requested-restart-turn.ts",
    "daemon/src/main.ts", "daemon/src/handler.ts", "daemon/src/exocortex-tool-runtime.ts"]) {
    files[file] = readFileSync(join(import.meta.dir, "../..", file), "utf8");
  }
  files["daemon/src/turn.test.ts"] = 'import "./orchestrator";';
  files["daemon/src/runtime.test.ts"] = 'import "./exocortex-tool-runtime";';
  const tree: Tree = { files: Object.keys(files), read: file => files[file] ?? "" };
  const affected = (path: string) => select([{ path: `daemon/src/${path}.ts`, status: "M" }], tree).suites.daemon;
  for (const file of ["main", "handler", "requested-restart"]) {
    expect(affected(file)).toEqual(["src/runtime.test.ts"]);
  }
  expect(affected("requested-restart-turn")).toEqual(["src/runtime.test.ts", "src/turn.test.ts"]);
});
