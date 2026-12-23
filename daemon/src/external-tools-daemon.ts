import { job } from "./freeze-monitor";
import { closeSync, mkdirSync, openSync, readFileSync } from "fs";
import { spawn, type ChildProcess } from "child_process";
import { log } from "./log";
import { isPrimaryInstance } from "@exocortex/shared/paths";
import {
  buildDaemonSpawnSpec,
  clearDaemonPidFile,
  currentDaemonOwner,
  type DaemonOwner,
  getDaemonStatePaths,
  killProcessGroup,
  reapStaleManagedDaemonPid,
  rotateDaemonLog,
  writeDaemonPidFile,
} from "./external-tools-daemon-process";
import type { ExternalToolDaemonAction, ExternalToolDaemonStatus, LoadedTool, ManifestDaemon } from "./external-tools-types";

interface ManagedDaemon {
  toolName: string;
  toolDir: string;
  config: ManifestDaemon;
  child: ChildProcess | null;
  restartCount: number;
  restartTimer: ReturnType<typeof setTimeout> | null;
  lastStartTime: number;
  stopping: boolean;
  starting: boolean;
  /** Another live exocortexd instance runs this tool's daemon; we leave it be. */
  foreignOwner: DaemonOwner | null;
}

/** Restart backoff schedule (ms). Resets after 5 min of stable uptime. */
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
const BACKOFF_RESET_MS = 5 * 60_000;
/** How often the primary instance looks again at a daemon another instance runs. */
const FOREIGN_RECHECK_MS = 60_000;
/** A clean exit this soon after start is usually "another copy is already running". */
const QUICK_EXIT_MS = 15_000;

function lastLogLine(logPath: string): string | null {
  try {
    const text = readFileSync(logPath, "utf-8");
    const lines = text.slice(-4096).split("\n").map((line) => line.trim()).filter(Boolean);
    const last = lines.at(-1);
    return last ? (last.length > 300 ? `${last.slice(0, 300)}…` : last) : null;
  } catch {
    return null;
  }
}

export interface DaemonSupervisorOptions {
  /** Identity recorded in pid files and compared when reaping. Default: this process. */
  owner?: DaemonOwner;
  /**
   * Keep checking a daemon another instance runs and take it over once that
   * instance lets go. Default: the primary instance does; a secondary gives up.
   */
  recheckForeign?: boolean;
}

function daemonSignature(daemon: ManifestDaemon | undefined): string {
  return JSON.stringify(daemon ?? null);
}

function daemonConfigChanged(oldTool: LoadedTool, newTool: LoadedTool): boolean {
  return oldTool.toolDir !== newTool.toolDir || daemonSignature(oldTool.manifest.daemon) !== daemonSignature(newTool.manifest.daemon);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ExternalToolDaemonSupervisor {
  private readonly daemons = new Map<string, ManagedDaemon>();
  private tools: LoadedTool[] = [];

  private ownerIdentity: DaemonOwner | null;
  private readonly recheckForeign: boolean | undefined;

  constructor(
    private readonly onRunningChange?: (toolName: string, running: boolean) => void,
    options: DaemonSupervisorOptions = {},
  ) {
    this.ownerIdentity = options.owner ?? null;
    this.recheckForeign = options.recheckForeign;
  }

  private get owner(): DaemonOwner {
    this.ownerIdentity ??= currentDaemonOwner();
    return this.ownerIdentity;
  }

  private get shouldRecheckForeign(): boolean {
    return this.recheckForeign ?? isPrimaryInstance();
  }

  get count(): number {
    return this.daemons.size;
  }

  setInitialTools(tools: LoadedTool[]): void {
    this.tools = tools;
  }

  startConfiguredDaemons(): void {
    for (const tool of this.tools) {
      if (tool.manifest.daemon) void this.startToolDaemon(tool);
    }
  }

  applyToolChanges(tools: LoadedTool[]): void {
    const oldByName = new Map(this.tools.map((tool) => [tool.manifest.name, tool]));
    const newByName = new Map(tools.map((tool) => [tool.manifest.name, tool]));

    // Stop daemons for removed tools or tools whose daemon config disappeared.
    for (const [name, oldTool] of oldByName) {
      const newTool = newByName.get(name);
      if (!newTool || (oldTool.manifest.daemon && !newTool.manifest.daemon)) {
        void this.stopToolDaemon(name);
      }
    }

    for (const [name, newTool] of newByName) {
      const oldTool = oldByName.get(name);
      if (!oldTool) {
        if (newTool.manifest.daemon) void this.startToolDaemon(newTool);
        continue;
      }

      if (!oldTool.manifest.daemon && newTool.manifest.daemon) {
        void this.startToolDaemon(newTool);
        continue;
      }

      if (oldTool.manifest.daemon && newTool.manifest.daemon && daemonConfigChanged(oldTool, newTool)) {
        void this.stopToolDaemon(name).then(() => this.startToolDaemon(newTool));
      }
    }

    this.tools = tools;
  }

  async manage(toolName: string, action: ExternalToolDaemonAction): Promise<ExternalToolDaemonStatus> {
    const tool = this.getToolByName(toolName);
    if (!tool) {
      throw new Error(`External tool '${toolName}' is not loaded`);
    }
    if (!tool.manifest.daemon) {
      throw new Error(`External tool '${toolName}' does not declare a supervised daemon`);
    }

    const before = this.daemons.get(toolName) ?? null;
    const wasRunning = Boolean(before?.child?.pid);

    switch (action) {
      case "status":
        return this.buildStatus(
          toolName,
          action,
          wasRunning
            ? `Supervised daemon '${toolName}' is running${before?.child?.pid ? ` (pid ${before.child.pid})` : ""}`
            : before?.foreignOwner
              ? this.foreignMessage(toolName, before.foreignOwner)
              : `Supervised daemon '${toolName}' is not running`,
          tool,
        );

      case "start":
        await this.startToolDaemon(tool);
        await this.waitForDaemonStateToSettle(toolName);
        if (wasRunning) {
          return this.buildStatus(toolName, action, `Supervised daemon '${toolName}' is already running`, tool);
        }
        return this.buildStatus(toolName, action, this.startMessage(toolName, "Started", "start"), tool);

      case "stop":
        if (!this.daemons.has(toolName)) {
          return this.buildStatus(toolName, action, `Supervised daemon '${toolName}' is already stopped`, tool);
        }
        await this.stopToolDaemon(toolName);
        await this.waitForDaemonStateToSettle(toolName);
        return this.buildStatus(toolName, action, `Stopped supervised daemon '${toolName}'`, tool);

      case "restart":
        if (this.daemons.has(toolName)) {
          await this.stopToolDaemon(toolName);
        }
        await this.startToolDaemon(tool);
        await this.waitForDaemonStateToSettle(toolName);
        return this.buildStatus(toolName, action, this.startMessage(toolName, "Restarted", "restart"), tool);
    }
  }

  private foreignMessage(toolName: string, owner: DaemonOwner): string {
    return `Supervised daemon '${toolName}' is run by another exocortexd (instance ${owner.instance}, pid ${owner.pid}); not starting a second copy`;
  }

  private startMessage(toolName: string, done: string, verb: string): string {
    const managed = this.daemons.get(toolName);
    if (managed?.child?.pid) return `${done} supervised daemon '${toolName}' (pid ${managed.child.pid})`;
    if (managed?.foreignOwner) return this.foreignMessage(toolName, managed.foreignOwner);
    return `Requested ${verb} for supervised daemon '${toolName}'`;
  }

  stopAll(): Promise<void> {
    const promises = [...this.daemons.keys()].map((name) => this.stopToolDaemon(name));
    return Promise.all(promises).then(() => {});
  }

  private spawnDaemonProcess(managed: ManagedDaemon): void {
    if (managed.child) return; // never a second copy of our own daemon
    const spec = buildDaemonSpawnSpec(managed.config.command);
    if (!spec) {
      log("warn", `external-tools: empty daemon command for '${managed.toolName}'`);
      return;
    }

    // Ensure config/ dir exists for the log/state files
    const { configDir, logPath } = getDaemonStatePaths(managed.toolDir);
    mkdirSync(configDir, { recursive: true });
    rotateDaemonLog(logPath);
    const logFd = openSync(logPath, "a");

    try {
      const child = job("start tool daemon", () => spawn(spec.cmd, spec.args, {
        cwd: managed.toolDir,
        stdio: ["ignore", logFd, logFd],
        env: { ...process.env, ...managed.config.env },
        detached: true,
      }));

      managed.child = child;
      managed.lastStartTime = Date.now();

      if (child.pid) {
        writeDaemonPidFile(managed.toolDir, child.pid, this.owner);
      }

      log("info", `external-tools: started daemon '${managed.toolName}' (pid ${child.pid})`);
      this.onRunningChange?.(managed.toolName, Boolean(child.pid));

      child.on("error", (err) => {
        log("warn", `external-tools: daemon '${managed.toolName}' spawn error: ${err.message}`);
        if (managed.child !== child) return;
        managed.child = null;
        if (child.pid) clearDaemonPidFile(managed.toolDir, child.pid);
        this.onRunningChange?.(managed.toolName, false);
        this.scheduleDaemonRestart(managed);
      });

      child.on("exit", (code, signal) => {
        const exitedPid = child.pid;
        const current = managed.child === child;
        if (current) managed.child = null;
        if (exitedPid) clearDaemonPidFile(managed.toolDir, exitedPid);
        if (current) this.onRunningChange?.(managed.toolName, false);

        if (managed.stopping || !current) return;

        log("warn", `external-tools: daemon '${managed.toolName}' exited (code=${code}, signal=${signal})`);

        const policy = managed.config.restart ?? "on-failure";
        const shouldRestart =
          policy === "always" || (policy === "on-failure" && code !== 0);
        if (!shouldRestart) this.logLeftStopped(managed, code, signal, policy);

        // A shell/package-manager wrapper can exit while descendants in its
        // detached process group keep running. Clean the whole group before a
        // replacement starts, otherwise the replacement collides with the
        // orphan's PID file/socket/authenticated session.
        const cleanup = exitedPid
          ? killProcessGroup(exitedPid, `orphaned descendants of daemon '${managed.toolName}'`)
          : Promise.resolve();
        void cleanup.then(() => {
          if (!managed.stopping && shouldRestart) this.scheduleDaemonRestart(managed);
        });
      });
    } finally {
      // Parent closes its copy — child inherited the fd on spawn
      closeSync(logFd);
    }
  }

  /**
   * A daemon its restart policy leaves down must not be down silently: say so,
   * with the last line it logged, and flag the usual cause of a quick clean
   * exit (another copy, e.g. one some other instance started, already runs).
   */
  private logLeftStopped(managed: ManagedDaemon, code: number | null, signal: NodeJS.Signals | null, policy: string): void {
    const uptimeMs = Date.now() - managed.lastStartTime;
    const quickClean = code === 0 && uptimeMs < QUICK_EXIT_MS;
    const last = lastLogLine(getDaemonStatePaths(managed.toolDir).logPath);
    log(
      "warn",
      `external-tools: daemon '${managed.toolName}' is left stopped: exited (code=${code}, signal=${signal}) after ${(uptimeMs / 1000).toFixed(1)}s and restart policy '${policy}' does not restart it`
        + (quickClean ? "; a clean exit this soon usually means another copy is already running" : "")
        + (last ? `; its last log line: ${last}` : "")
        + `; start it with manage_external_tool_daemon`,
    );
  }

  private trySpawnDaemonProcess(managed: ManagedDaemon): void {
    try {
      this.spawnDaemonProcess(managed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      managed.child = null;
      this.onRunningChange?.(managed.toolName, false);
      log("warn", `external-tools: failed to start daemon '${managed.toolName}': ${msg}`);
      if (!managed.stopping) {
        this.scheduleDaemonRestart(managed);
      }
    }
  }

  private scheduleDaemonRestart(managed: ManagedDaemon): void {
    if (managed.stopping) return;

    // Reset backoff after sustained uptime
    const uptime = Date.now() - managed.lastStartTime;
    if (uptime > BACKOFF_RESET_MS) managed.restartCount = 0;

    const delay = BACKOFF_MS[Math.min(managed.restartCount, BACKOFF_MS.length - 1)];
    managed.restartCount++;

    log("info", `external-tools: restarting daemon '${managed.toolName}' in ${delay / 1000}s (attempt ${managed.restartCount})`);

    this.scheduleLaunch(managed, delay);
  }

  private scheduleLaunch(managed: ManagedDaemon, delay: number): void {
    if (managed.restartTimer) clearTimeout(managed.restartTimer);
    managed.restartTimer = setTimeout(() => {
      managed.restartTimer = null;
      if (!managed.stopping) void this.launch(managed);
    }, delay);
    managed.restartTimer.unref?.();
  }

  /** Reap our own stale copy, defer to another live instance's, or spawn. */
  private async launch(managed: ManagedDaemon): Promise<void> {
    if (managed.child || managed.starting || managed.stopping) return;
    managed.starting = true;
    try {
      const stale = await reapStaleManagedDaemonPid(managed.toolDir, managed.toolName, this.owner);
      if (managed.stopping || managed.child) return;
      if (stale.kind === "foreign") {
        if (!managed.foreignOwner) {
          log(
            "warn",
            `external-tools: daemon '${managed.toolName}' (pid ${stale.pid}) is supervised by another live exocortexd (instance ${stale.owner.instance}, pid ${stale.owner.pid}); leaving it alone`
              + (this.shouldRecheckForeign ? " and taking over once it lets go" : ""),
          );
        }
        managed.foreignOwner = stale.owner;
        if (this.shouldRecheckForeign) this.scheduleLaunch(managed, FOREIGN_RECHECK_MS);
        return;
      }
      if (managed.foreignOwner) {
        log("info", `external-tools: daemon '${managed.toolName}' is no longer run by another instance; starting it here`);
        managed.foreignOwner = null;
      }
      this.trySpawnDaemonProcess(managed);
    } finally {
      managed.starting = false;
    }
  }

  private async startToolDaemon(tool: LoadedTool): Promise<void> {
    if (!tool.manifest.daemon) return;

    let managed = this.daemons.get(tool.manifest.name);
    if (managed?.child || managed?.starting) return; // already running / starting

    if (!managed) {
      managed = {
        toolName: tool.manifest.name,
        toolDir: tool.toolDir,
        config: tool.manifest.daemon,
        child: null,
        restartCount: 0,
        restartTimer: null,
        lastStartTime: 0,
        stopping: false,
        starting: false,
        foreignOwner: null,
      };
      this.daemons.set(tool.manifest.name, managed);
    } else {
      managed.toolDir = tool.toolDir;
      managed.config = tool.manifest.daemon;
      managed.stopping = false;
    }

    // A manual start replaces a pending backoff restart; left armed, that
    // timer would later start a second copy beside this one.
    if (managed.restartTimer) {
      clearTimeout(managed.restartTimer);
      managed.restartTimer = null;
    }

    try {
      await this.launch(managed);
    } finally {
      if (managed.stopping && !managed.child && this.daemons.get(tool.manifest.name) === managed) {
        this.daemons.delete(tool.manifest.name);
      }
    }
  }

  private stopToolDaemon(name: string): Promise<void> {
    const managed = this.daemons.get(name);
    if (!managed) return Promise.resolve();

    managed.stopping = true;

    if (managed.restartTimer) {
      clearTimeout(managed.restartTimer);
      managed.restartTimer = null;
    }

    if (!managed.child || !managed.child.pid) {
      this.daemons.delete(name);
      this.onRunningChange?.(name, false);
      return Promise.resolve();
    }

    const child = managed.child;
    const pid = child.pid!;

    return new Promise<void>((resolve) => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        managed.child = null;
        clearDaemonPidFile(managed.toolDir, pid);
        this.daemons.delete(name);
        this.onRunningChange?.(name, false);
        resolve();
      };

      child.once("exit", () => {
        log("info", `external-tools: daemon '${name}' stopped (pid ${pid})`);
        settle();
      });

      void killProcessGroup(pid, `daemon '${name}'`).then(() => {
        settle();
      });
    });
  }

  private getToolByName(name: string): LoadedTool | null {
    return this.tools.find((tool) => tool.manifest.name === name) ?? null;
  }

  private buildStatus(
    toolName: string,
    action: ExternalToolDaemonAction,
    message: string,
    tool: LoadedTool | null = this.getToolByName(toolName),
  ): ExternalToolDaemonStatus {
    const managed = this.daemons.get(toolName) ?? null;
    const configured = Boolean(tool?.manifest.daemon);
    const pid = managed?.child?.pid ?? null;
    return {
      toolName,
      action,
      configured,
      managed: managed !== null,
      running: pid !== null,
      pid,
      restartPolicy: tool?.manifest.daemon?.restart ?? (configured ? "on-failure" : null),
      message,
    };
  }

  private async waitForDaemonStateToSettle(toolName: string, checks = 4, delayMs = 50): Promise<void> {
    for (let i = 0; i < checks; i++) {
      await sleep(delayMs);
      const managed = this.daemons.get(toolName);
      if (!managed?.starting) return;
    }
  }
}
