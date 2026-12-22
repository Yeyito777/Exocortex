/**
 * A command's POSIX process group, for a command spawned as its leader: its
 * pid is the group's id.
 *
 * The group outlives the command when it left a background job, so signals must
 * still reach it then. The system keeps the id free for as long as the group
 * has members and may hand it out again after that, so once the command has
 * exited the group is watched, and never signalled again after it was empty.
 */

const WATCH_INTERVAL_MS = 1_000;

export class ProcessGroup {
  private exited = false;
  private empty = false;
  private watch: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly pid: number) {}

  /** Call as soon as the command itself has exited. */
  leaderExited(): void {
    if (this.exited) return;
    this.exited = true;
    if (!this.alive()) return;
    this.watch = setInterval(() => this.alive(), WATCH_INTERVAL_MS);
    this.watch.unref?.();
  }

  /** Whether anything still runs in the group. */
  alive(): boolean {
    if (this.empty) return false;
    try {
      process.kill(-this.pid, 0);
      return true;
    } catch (error) {
      // EPERM: members exist that this user may not signal.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
      if (this.exited) {
        this.empty = true;
        this.stopWatching();
      }
      return false;
    }
  }

  /** Signal every member; false if the group is gone or refused it. */
  signal(signal: NodeJS.Signals): boolean {
    if (!this.alive()) return false;
    try { return process.kill(-this.pid, signal); } catch { return false; }
  }

  /** The command is finished with. */
  stopWatching(): void {
    if (this.watch) clearInterval(this.watch);
    this.watch = undefined;
  }
}
