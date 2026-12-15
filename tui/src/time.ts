/**
 * Time helpers for UI refresh scheduling and timestamp display.
 */

/**
 * Return the delay until the next whole elapsed-second boundary.
 *
 * Example: if a stream started 1.25s ago, this returns 750ms so the next
 * render lands on the 2s transition instead of "1 second from now".
 */
export function msUntilNextElapsedSecond(startedAt: number, now = Date.now()): number {
  const elapsed = Math.max(0, now - startedAt);
  const remainder = elapsed % 1000;
  return remainder === 0 ? 1000 : 1000 - remainder;
}

/** Cap sustained chunk updates at 20 fps. Rendering and idle time both
 * count toward the interval, so a chunk after a pause can paint at once. */
export function msUntilStreamFrame(lastFrameStartedAt: number, now = performance.now()): number {
  return Math.max(0, Math.ceil(lastFrameStartedAt + 50 - now));
}

/** Format a timestamp for display in system notices and metadata. */
export function formatTimestamp(timestamp: number, locale = "en-US"): string {
  return new Date(timestamp).toLocaleString(locale);
}
