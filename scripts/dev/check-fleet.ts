import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkInputs } from "./check-coordination";
import { prepareCheck, quote } from "./check-ssh";

/** Match fleet-cli/src/fleet.c whale_is_busy, including its override. */
export function whaleIsBusy(pressure: string, forced?: string): boolean {
  if (forced !== undefined) return forced.startsWith("1");
  return Number(/^some avg10=([\d.]+)/.exec(pressure)?.[1]) >= 25;
}

// Fleet's single-command protocol doesn't carry repositories. Share its
// off switch, slots and existing ControlMaster. Never dial another host if
// the socket has disappeared, even if that host answers to the same name.
function kitsune(): ((limit: string) => string[]) | undefined {
  if (process.platform !== "linux" || !whaleIsBusy(readFileSync("/proc/pressure/cpu", "utf8"), process.env.FLEET_BUSY)) return;
  const config = process.env.FLEET_MACHINES ?? join(homedir(), ".config/fleet/machines");
  const row = readFileSync(config, "utf8").match(/^[ \t]*kitsune[ \t]+([\w.-]+)[ \t]+(\d+)[ \t]+(\d+)\b/m);
  if (!row) return;
  const [, host, slots, run] = row;
  const state = join(process.env.FLEET_STATE ?? join(homedir(), ".local/state/fleet"), "kitsune");
  try {
    const until = parseInt(readFileSync(state + ".off", "utf8"), 10);
    if (!until || until * 1000 > Date.now()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  // A check uses both general slots. Leave the compiler's reserved slot
  // available, but don't start a check on top of an active compile.
  if (!(Number(run) > 0 && Number(run) <= Number(slots) && Number(slots) <= 32)) return;
  const command: string[] = [];
  for (let i = 0; i < Number(slots); i++) {
    // ssh closes inherited descriptors. Keep flock itself alive for the duration.
    const lock = ["flock", "-n", "-o", state + "." + i];
    if (i < Number(run)) command.push(...lock);
    else if (Bun.spawnSync([...lock, "true"], { stderr: "ignore" }).exitCode !== 0) return;
  }
  const socket = `/run/user/${process.getuid!()}/fleet-kitsune`;
  // A dead multiplexed link can hang after ssh has connected. Put the
  // timeout inside the locks so it stops ssh and releases both slots.
  return limit => [...command, "timeout", "-k", "1", limit, "ssh", "-F", "/dev/null", "-S", socket, "-oProxyCommand=false", "-oBatchMode=yes", "-T", "--", host];
}

/** null means the caller must check locally. Never retry a failed test. */
export async function tryFleetCheck(root: string, base: string | undefined, changed: boolean, args: string[]): Promise<number | null> {
  let before: string;
  let status: number;
  try {
    const command = kitsune();
    if (!command) return null;
    const script = readFileSync(join(import.meta.dir, "check-fleet.sh"), "utf8");
    const remote = (limit: string, ...values: string[]) => [...command(limit), "sh -c " + quote(script) + " check " + values.map(quote).join(" ")];
    const probe = Bun.spawnSync(remote("2", "probe"), { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const seed = probe.stdout.toString().trim();
    if (probe.exitCode !== 0 || !/^[a-f0-9]{40}$/.test(seed)) return null;
    const snapshot = prepareCheck(root, base, seed);
    before = snapshot.before;
    const { baseline, tree, patch } = snapshot;
    const data = Buffer.concat([baseline, patch]);
    const proc = Bun.spawn(remote("610", Bun.revision, String(data.length), String(baseline.length), tree,
      ...(changed ? ["--base", tree] : []), ...args), {
      stdin: data.length ? data : "ignore", stdout: "inherit", stderr: "inherit",
    });
    status = await proc.exited;
  } catch {
    return null;
  }
  if (status === 42) return 1;
  if (status !== 0) return null;
  try {
    if (before === checkInputs(root)) return 0;
  } catch { /* the checkout disappeared */ }
  console.error("check: checkout changed during the Kitsune check");
  return 1;
}
