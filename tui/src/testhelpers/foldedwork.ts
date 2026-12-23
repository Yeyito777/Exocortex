import { requestElidedBlocksIfNeeded } from "../events/elided-blocks";
import type { DaemonActions } from "../events/types";
import type { RenderState } from "../state";

/** The ticks main.ts takes to lay work out below a scrolled-up reader; returns how many. */
export function layOutFoldedWork(state: RenderState, daemon = {} as DaemonActions): number {
  let ticks = 0;
  for (; state.preparingLayout; ticks++) requestElidedBlocksIfNeeded(state, daemon);
  return ticks;
}
