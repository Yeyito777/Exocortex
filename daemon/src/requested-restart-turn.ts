/** A calling turn can finish without loading the restart executor or its
 * CLI. Only the daemon that scheduled a restart has a pending callback. */
type Finish = (aborted: boolean, endedAt: number) => void;
let pending: { convId: string; finish: Finish } | undefined;

export function watchRestartTurn(convId: string, finish: Finish): void {
  pending = { convId, finish };
}

export function forgetRestartTurn(): void {
  pending = undefined;
}

export function noteRequestedRestartTurnEnded(convId: string, aborted: boolean, now = Date.now()): void {
  if (pending?.convId !== convId) return;
  const { finish } = pending;
  pending = undefined;
  finish(aborted, now);
}
