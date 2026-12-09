/**
 * Terminal lifecycle utilities.
 *
 * ANSI escape sequences for entering/leaving the alternate screen,
 * cursor visibility, and screen clearing. Used by main.ts for
 * terminal setup/teardown.
 */

const ESC = "\x1b[";

export const hide_cursor = `${ESC}?25l`;
export const show_cursor = `${ESC}?25h`;
export const enter_alt = `${ESC}?1049h`;
export const leave_alt = `${ESC}?1049l`;
export const enable_bracketed_paste = `${ESC}?2004h`;
export const disable_bracketed_paste = `${ESC}?2004l`;
// Kitty OSC 5522 companion mode: terminal paste actions report available MIME
// types so applications can request images and other non-text clipboard data.
export const query_clipboard_paste_events = `${ESC}?5522$p`;
export const enable_clipboard_paste_events = `${ESC}?5522h`;
export const disable_clipboard_paste_events = `${ESC}?5522l`;
export const enable_kitty_kbd = `${ESC}>27u`;  // push kitty kbd: disambiguate + event types + all keys + associated text
export const disable_kitty_kbd = `${ESC}<u`;    // pop keyboard mode
// All motion + SGR extended encoding + st's modifier change reports (Shift without moving the mouse).
export const enable_mouse = `${ESC}?1003h${ESC}?1006h${ESC}?7778h`;
/** Focus reports (CSI I / CSI O): whether the owner is at this terminal (presence.ts). */
export const enable_focus_events = `${ESC}?1004h`;
export const disable_focus_events = `${ESC}?1004l`;
export const disable_mouse = `${ESC}?1003l${ESC}?1006l${ESC}?7778l`;

/** OSC 777 mouseshape: switch X cursor between text (I-beam), pointer (arrow), and hand (clickable). */
export const mouse_cursor_text = `\x1b]777;mouseshape;text\x07`;
export const mouse_cursor_pointer = `\x1b]777;mouseshape;pointer\x07`;
export const mouse_cursor_hand = `\x1b]777;mouseshape;hand\x07`;
export const cursor_block = `${ESC}2 q`;       // steady block (vim normal)
export const cursor_underline = `${ESC}4 q`;   // steady underline (vim pending operator)
export const cursor_bar = `${ESC}6 q`;         // steady bar (vim insert / default)
export const erase_to_eol = `${ESC}K`;         // erase to end of line (uses current bg)
export const RESET = `${ESC}0m`;

/** OSC 12: set terminal cursor color (hex string like "#rrggbb"). */
export const set_cursor_color = (hex: string) => `\x1b]12;${hex}\x1b\\`;
/** OSC 112: reset terminal cursor color to default. */
export const reset_cursor_color = `\x1b]112\x1b\\`;

// ── Rendering primitives ──────────────────────────────────────────

/**
 * Apply a background color as a layer beneath line content.
 *
 * - Sets bg then immediately erases to EOL, flooding the rest of
 *   the row with the desired background
 * - Content is drawn on top, overwriting the filled cells
 * - Replaces every \x1b[0m reset with reset + re-apply bg
 *   (so bg persists through styled spans)
 * - Resets at end so subsequent lines are clean
 *
 * erase_to_eol comes *before* the content so that full-width lines
 * (e.g. separator ─ rows) don't lose their last character to a
 * trailing \x1b[K issued at the rightmost column.
 *
 * Works for any line: text, empty, metadata, padding.
 */
export function applyLineBg(line: string, bg: string): string {
  // Replace all resets with reset + bg re-apply
  const patched = line.replaceAll(RESET, `${RESET}${bg}`);
  return `${bg}${erase_to_eol}${patched}${RESET}`;
}
