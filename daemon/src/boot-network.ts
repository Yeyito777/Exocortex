import { runCommand } from "./commands";
import { connectivity, type ConnectivityMonitor } from "./connectivity";
import { log } from "./log";

/**
 * network-online.target can precede even the appearance of the NIC. On a
 * cold systemd boot let overdue shell commands wait for actual connectivity.
 * The end of system startup releases local work even on an offline machine.
 * No delay for ordinary daemon restarts or systems without systemd.
 */
export async function waitForBootNetwork(
  signal: AbortSignal,
  monitor: ConnectivityMonitor = connectivity,
  run = runCommand,
): Promise<void> {
  const boot = new AbortController();
  const untilReady = AbortSignal.any([signal, boot.signal]);
  const status = ["systemctl", "is-system-running"];
  try {
    // A system that is still starting returns a non-zero status.
    const { stdout } = await run(status, { signal: untilReady });
    if (!["initializing", "starting"].includes(stdout.toString().trim()) || untilReady.aborted) return;
    const connected = async () => {
      if (monitor.isOnline() && await monitor.check(untilReady)) return;
      log("info", "chrono: waiting for connectivity or system startup before launching overdue commands");
      await monitor.waitForOnline(untilReady);
    };
    await Promise.race([connected(), run([...status, "--wait"], { signal: untilReady })]);
  } catch (error) {
    if (!signal.aborted && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      log("warn", `chrono: could not check system startup: ${String(error)}`);
    }
  } finally {
    boot.abort();
  }
}
