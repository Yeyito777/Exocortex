import { expect, test } from "bun:test";
import { outsideDaemonUnit } from "./shell-runner";

test("a provider's agent server leaves the daemon's unit and ends with it", () => {
  const argv = outsideDaemonUnit("codex", ["/bin/codex", "app-server"], "exocortex-daemon.service");
  expect(argv.slice(0, 2)).toEqual(["systemd-run", "--user"]);
  expect(argv).toContain("--scope");
  expect(argv).toContain("--property=BindsTo=exocortex-daemon.service");
  expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["/bin/codex", "app-server"]);
});

test("without a systemd unit it runs as is", () => {
  expect(outsideDaemonUnit("codex", ["/bin/codex"], null)).toEqual(["/bin/codex"]);
});
