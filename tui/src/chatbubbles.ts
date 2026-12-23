import { readExocortexConfig } from "@exocortex/shared/config";
import { updateConfig } from "./configfile";

/**
 * Where his message bubbles sit: at the right (default), text flush right, or
 * at the left, text flush left. What hangs on a bubble's edge (reply quote,
 * reaction chip, provenance and queue labels, images) follows it. TUI-only;
 * set with /chat-bubbles.
 */
export type BubbleSide = "left" | "right";

export const DEFAULT_BUBBLE_SIDE: BubbleSide = "right";

export function loadBubbleSidePreference(): BubbleSide {
  return readExocortexConfig().tui?.chatBubbles === "left" ? "left" : DEFAULT_BUBBLE_SIDE;
}

export function saveBubbleSidePreference(chatBubbles: BubbleSide): void {
  updateConfig((config) => {
    config.tui = { ...(config.tui ?? {}), chatBubbles };
  });
}
