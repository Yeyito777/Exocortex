import { expect, test } from "bun:test";
import { waitForBootNetwork } from "./boot-network";
import type { runCommand } from "./commands";
import { ConnectivityMonitor } from "./connectivity";
import { FakeClock, flush, scriptedProbe } from "./connectivity-test-helpers";

function setup(state = "starting") {
  const clock = new FakeClock();
  const probe = scriptedProbe(false);
  const monitor = new ConnectivityMonitor({ clock, probe });
  const controller = new AbortController();
  const finished = Promise.withResolvers<void>();
  let waiting = false;
  const run: typeof runCommand = async (argv, { signal } = {}) => {
    expect(argv.slice(0, 2)).toEqual(["systemctl", "is-system-running"]);
    if (argv.includes("--wait")) {
      waiting = true;
      signal?.addEventListener("abort", () => finished.resolve());
      await finished.promise;
      waiting = false;
    }
    return { stdout: Buffer.from(state + "\n"), stderr: Buffer.alloc(0), exitCode: 1, signal: null, timedOut: false };
  };
  let ready = false;
  const result = waitForBootNetwork(controller.signal, monitor, run).then(() => { ready = true; });
  return { probe, clock, controller, finished, result, ready: () => ready, waiting: () => waiting };
}

test("cold boot releases overdue commands when the network comes up before systemd settles", async () => {
  const boot = setup();
  await flush();
  expect(boot.waiting()).toBe(true);
  await boot.clock.advance(35_000);
  expect(boot.ready()).toBe(false);
  boot.probe.reachable = true;
  await boot.clock.advance(10_000);
  expect(boot.ready()).toBe(true);
  expect(boot.waiting()).toBe(false);
});

test.each(["offline", "shutdown"])("system startup is the end of the wait even when %s", async mode => {
  const boot = setup();
  await flush();
  expect(boot.waiting()).toBe(true);
  if (mode === "shutdown") boot.controller.abort();
  else boot.finished.resolve();
  await boot.result;
  expect(boot.waiting()).toBe(false);
});

test.each(["degraded", "running", "offline"])("ordinary restart when system state is %s does not probe the network", async state => {
  const boot = setup(state);
  await boot.result;
  expect(boot.probe.calls).toBe(0);
});
