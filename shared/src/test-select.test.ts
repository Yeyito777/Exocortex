import { expect, test } from "bun:test";
import { select, type Change } from "../../scripts/dev/test-select";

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
