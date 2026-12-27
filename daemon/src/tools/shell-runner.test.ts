import { expect, spyOn, test } from "bun:test";
import * as shellRunner from "./shell-runner";
import { executeBashBackgroundable } from "./bash";
import { execCommand } from "./unified-exec";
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

test("a burst of shell starts yields to other work and honors stops while waiting", async () => {
  const launches: string[] = [];
  const spawn = spyOn(shellRunner, "spawnShellRunner").mockImplementation(({ cwd }) => {
    launches.push(cwd);
    throw new Error("mock launcher");
  });
  try {
    const stop = new AbortController();
    let atStop = -1;
    const stopped = new Promise<void>(resolve => setImmediate(() => {
      atStop = launches.length;
      stop.abort();
      resolve();
    }));
    const commands = Array.from({ length: 24 }, (_, i) => {
      const context = { cwd: `shell-${i}`, conversationId: `agent-${i}` };
      const signal = i === 20 || i === 21 ? stop.signal : undefined;
      return i % 2
        ? execCommand.execute({ cmd: "true" }, context, signal)
        : executeBashBackgroundable({ command: "true" }, signal, undefined, context);
    });
    await Promise.all([...commands, stopped]);
    expect(atStop).toBeLessThan(20);
    expect(launches).toEqual(commands.map((_, i) => `shell-${i}`).filter((_, i) => i !== 20 && i !== 21));
  } finally {
    spawn.mockRestore();
  }
});
