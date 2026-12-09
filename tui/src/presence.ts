/**
 * Whether the owner is at this terminal, for the daemon (docs/owner-chat.md):
 * focus from the terminal's focus reports (CSI ?1004h: `CSI I` / `CSI O`;
 * null until the terminal sends one) and when he last pressed a key or used
 * the mouse. Sent on a focus change, on input at most once a minute, and again
 * after each connect; only to daemons that offer send_user_message.
 */

import { SEND_USER_MESSAGE_TOOL } from "./messages";
import type { ClientPresenceCommand } from "./protocol";

/** Input refreshes the daemon's copy at most this often (its away window is minutes). */
export const PRESENCE_INPUT_REFRESH_MS = 60_000;

export class PresenceTracker {
  private focused: boolean | null = null;
  private lastInputAt = Date.now();
  private lastSentAt = 0;
  private lastSentFocused: boolean | null | undefined = undefined;

  constructor(
    private readonly send: (command: ClientPresenceCommand) => void,
    private readonly supported: () => boolean,
  ) {}

  /** A key, paste or mouse event. */
  input(now = Date.now()): void {
    this.lastInputAt = now;
    // Typing into an unfocused terminal can't happen; a terminal that never reports focus stays null.
    if (now - this.lastSentAt >= PRESENCE_INPUT_REFRESH_MS) this.flush(now);
  }

  focus(focused: boolean, now = Date.now()): void {
    this.focused = focused;
    if (focused) this.lastInputAt = now;
    if (focused !== this.lastSentFocused) this.flush(now);
  }

  /** After a (re)connect: the daemon forgot this client's presence. */
  connected(now = Date.now()): void {
    this.lastSentFocused = undefined;
    this.flush(now);
  }

  private flush(now: number): void {
    if (!this.supported()) return;
    this.lastSentAt = now;
    this.lastSentFocused = this.focused;
    this.send({ type: "client_presence", focused: this.focused, lastInputAt: this.lastInputAt });
  }
}

/** The daemon understands client_presence when it offers send_user_message. */
export function daemonTakesPresence(tools: readonly { name: string }[]): boolean {
  return tools.some(tool => tool.name === SEND_USER_MESSAGE_TOOL);
}
