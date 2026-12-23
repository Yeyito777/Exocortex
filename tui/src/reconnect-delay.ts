/**
 * Delay before the TUI's next daemon reconnect attempt after a failed one.
 *
 * A local attempt is a socket existence check plus connect, so retry briskly
 * for the first few seconds: a graceful daemon restart is usually back within
 * one or two seconds, and a fixed one-second step added up to a full second of
 * perceived downtime. SSH attempts spawn a process each time; keep them slow,
 * and slower once the host has been gone for minutes: a key press or the
 * machine waking tries at once (main.ts).
 */
export const FAST_LOCAL_RECONNECT_MS = 50;
export const FAST_LOCAL_RECONNECT_ATTEMPTS = 100;
export const SLOW_RECONNECT_MS = 1000;

export const SSH_BRISK_ATTEMPTS = 120;
export const SSH_IDLE_RECONNECT_MS = 15_000;

export function reconnectDelayMs(failedAttempts: number, remote: boolean): number {
  if (remote && failedAttempts >= SSH_BRISK_ATTEMPTS) return SSH_IDLE_RECONNECT_MS;
  if (!remote && failedAttempts < FAST_LOCAL_RECONNECT_ATTEMPTS) return FAST_LOCAL_RECONNECT_MS;
  return SLOW_RECONNECT_MS;
}
