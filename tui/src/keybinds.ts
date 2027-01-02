/**
 * Keybind definitions.
 *
 * Maps raw key events to semantic actions. The single source of truth
 * for all keybindings in the TUI. Every handler checks action names,
 * never raw key types.
 *
 * To change a keybind: edit this file. One line, one place.
 * Future: load from user config to make keybinds customizable.
 */

import type { KeyEvent } from "./input";

// ── Actions ─────────────────────────────────────────────────────────

type SidebarTopShortcut = `sidebar_focus_top_${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`;

export type Action =
  // Global
  | "quit"
  | "abort"
  | "background_tool"
  | "restart_daemon"
  | "sidebar_toggle"
  | "focus_cycle"
  | "paste_image"
  // Chat / focus
  | "focus_prompt"
  | "focus_history"
  // Prompt editing
  | "submit"
  | "newline"
  | "delete_back"
  | "delete_forward"
  | "cursor_left"
  | "cursor_right"
  | "cursor_up"
  | "cursor_down"
  | "cursor_home"
  | "cursor_end"
  // Navigation (sidebar, history scroll)
  | "nav_up"
  | "nav_down"
  | "nav_select"
  | "delete"
  | "mark"
  | "toggle_unread"
  | "pin"
  | "move_up"
  | "move_down"
  | "move_to_top"
  | "clone"
  | "unwrap_folder"
  | "undo_delete"
  | "redo_delete"
  // Scrolling
  | "scroll_line_up"
  | "scroll_line_down"
  | "scroll_half_up"
  | "scroll_half_down"
  | "scroll_page_up"
  | "scroll_page_down"
  | "scroll_top"
  | "scroll_bottom"
  // Conversation
  | "new_conversation"
  | "edit_message"
  // Display toggles
  | "toggle_all_messages"
  | "toggle_turn_work"
  | "toggle_tool_output"
  // Model ladder (Shift+Up/Down)
  | "model_ladder_up"
  | "model_ladder_down"
  // Screens
  | "open_accounts"
  | "open_instructions"
  | "toggle_resources"
  // Sidebar navigation (from any panel)
  | "sidebar_next"
  | "sidebar_prev"
  | "sidebar_focus_previous"
  | "sidebar_next_unread"
  | "sidebar_prev_unread"
  | SidebarTopShortcut
  // Sidebar jumps: streaming/waiting conversations, folders
  | "nav_prev_streaming"
  | "nav_next_streaming"
  | "nav_prev_folder"
  | "nav_next_folder"
  // History cursor motions
  | "history_left"
  | "history_right"
  | "history_up"
  | "history_down"
  | "history_w"
  | "history_b"
  | "history_e"
  | "history_W"
  | "history_B"
  | "history_E"
  | "history_0"
  | "history_dollar"
  | "history_half_up"
  | "history_half_down"
  | "history_far_left"
  | "history_far_right"
  | "history_gg"
  | "history_G"
  | "history_yy"
  | "history_visual_yank"
  | "history_append_selection"
  | "history_prev_message"
  | "history_next_message"
  | "history_prev_ai_message"
  | "history_next_ai_message";

// ── Keybind map ─────────────────────────────────────────────────────

/** Key type → action. For "char" keys, use char:<char> format. */
const BINDS: Record<string, Action> = {
  // Global
  "ctrl-c":     "quit",
  "ctrl-a":     "background_tool",
  "ctrl-q":     "abort",
  "ctrl-r":     "redo_delete",
  "ctrl-shift-r": "restart_daemon",
  "ctrl-m":     "sidebar_toggle",
  "ctrl-s":     "sidebar_toggle",
  "ctrl-j":     "focus_cycle",
  "ctrl-k":     "focus_cycle",

  // Chat focus switching
  "ctrl-n":     "focus_history",

  // Conversation
  "ctrl-p":       "new_conversation",
  "ctrl-shift-o": "new_conversation",

  // Model ladder: one rung up / down for the open conversation
  "shift-up":     "model_ladder_up",
  "shift-down":   "model_ladder_down",

  // Clipboard image paste
  "ctrl-v":       "paste_image",

  // Views, each showing more (docs/owner-chat.md): Ctrl+O the chat or every
  // message, Ctrl+I every turn's work, Ctrl+Shift+I tool output too. Ctrl+I
  // and Ctrl+Shift+I need the kitty keyboard protocol to differ from Tab and
  // Shift+Tab; without it, those in the history (which has no Tab of its own) stand in.
  "ctrl-o":       "toggle_all_messages",
  "ctrl-i":       "toggle_turn_work",
  "ctrl-shift-i": "toggle_tool_output",

  // Sidebar quick nav (normal mode for character bindings). In the sidebar J/K
  // move the selection an eighth of the visible list, as they move the history
  // cursor; in the history the vim keymap takes them (the cursor
  // moves a quarter page in view); from the prompt Shift+K enters the history
  // one Shift+K up and Shift+J does nothing.
  "char:J":     "sidebar_next",
  "char:K":     "sidebar_prev",
  "char:t":     "sidebar_next_unread",
  "char:T":     "sidebar_prev_unread",
  "f14":        "sidebar_focus_top_1",
  "f15":        "sidebar_focus_top_2",
  "f16":        "sidebar_focus_top_3",
  "f17":        "sidebar_focus_top_4",
  "f18":        "sidebar_focus_top_5",
  "f19":        "sidebar_focus_top_6",
  "f20":        "sidebar_focus_top_7",
  "f21":        "sidebar_focus_top_8",
  "f22":        "sidebar_focus_top_9",
  "f24":        "sidebar_focus_previous",

  // Conversation editing
  "ctrl-w":     "edit_message",

  // Scrolling
  "ctrl-y":     "scroll_line_up",
  "ctrl-e":     "scroll_line_down",
  "ctrl-u":     "scroll_half_up",
  "ctrl-d":     "scroll_half_down",
  "ctrl-b":     "scroll_page_up",
  "ctrl-f":     "scroll_page_down",

  // Prompt editing
  "enter":      "submit",
  "ctrl-l":     "newline",
  "shift-enter": "newline",
  "backspace":  "delete_back",
  "delete":     "delete_forward",
  "left":       "cursor_left",
  "right":      "cursor_right",
  "up":         "cursor_up",
  "down":       "cursor_down",
  "home":       "cursor_home",
  "end":        "cursor_end",

};

/**
 * Context-specific bindings — only active outside the prompt.
 * These keys are regular chars when typing, but navigation
 * actions in sidebar/history contexts.
 */
const NAV_BINDS: Record<string, Action> = {
  "char:j":     "nav_down",
  "char:k":     "nav_up",
  "char:i":     "focus_prompt",
  "char:a":     "focus_prompt",
  "char:d":     "delete",
  "char:D":     "delete",
  "char:e":     "move_up",
  "char:E":     "move_down",
  "char:c":     "clone",
  "char:x":     "unwrap_folder",
  "char:u":     "undo_delete",
  "char:H":     "nav_prev_streaming",
  "char:L":     "nav_next_streaming",
  "char:[":     "nav_prev_folder",
  "char:]":     "nav_next_folder",
};

// ── Context ─────────────────────────────────────────────────────────

export type KeyContext = "prompt" | "navigation";

// ── Resolver ────────────────────────────────────────────────────────

/**
 * Resolve a key event to a semantic action.
 * Returns null if the key has no binding.
 *
 * context = "navigation" enables j/k/i/a bindings (sidebar, history).
 * context = "prompt" (default) keeps those as regular character input.
 */
export function resolveAction(key: KeyEvent, context: KeyContext = "prompt"): Action | null {
  // Check char-specific bindings
  if (key.type === "char" && key.char) {
    // Navigation-context bindings (j/k/i/a)
    if (context === "navigation") {
      const navAction = NAV_BINDS[`char:${key.char}`];
      if (navAction) return navAction;
    }

    // Global char bindings
    const charAction = BINDS[`char:${key.char}`];
    if (charAction) return charAction;
  }

  // Check type-level bindings
  return BINDS[key.type] ?? null;
}

export function sidebarTopShortcutIndex(action: Action | null): number | null {
  if (!action?.startsWith("sidebar_focus_top_")) return null;
  const index = Number(action.slice("sidebar_focus_top_".length));
  return Number.isInteger(index) && index >= 1 && index <= 9 ? index : null;
}
