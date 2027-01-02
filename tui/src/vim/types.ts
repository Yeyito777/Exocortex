/**
 * Vim system types.
 *
 * Core type definitions for the vim engine.
 * No runtime logic — pure type declarations.
 */

import type { Action } from "../keybinds";
import type { FindKind } from "./motions";

// ── Mode ───────────────────────────────────────────────────────────

export type VimMode = "normal" | "insert" | "visual" | "visual-line";

// ── Context ────────────────────────────────────────────────────────

/** Maps to the TUI's focus state. */
export type VimContext = "prompt" | "history" | "sidebar";

// ── State ──────────────────────────────────────────────────────────

export interface VimState {
  mode: VimMode;
  /** Pending operator waiting for a motion/textobject ("d", "c", "y"). */
  pendingOperator: string | null;
  pendingOperatorKey: string | null;
  /** Text object modifier ("i" or "a") waiting for specifier key.
   *  Set after an operator in normal mode, or standalone in visual mode. */
  pendingTextObjectModifier: "i" | "a" | null;
  /** Accumulated multi-key prefix ("g" waiting for "g" → "gg"). */
  pendingKeys: string;
  /** Numeric prefix (e.g. 3 in "3w"). Null = 1. */
  count: number | null;
  /** Count typed before a pending operator (the 2 in "2d3w"); multiplies the motion count. */
  operatorCount: number | null;
  /** Characters Shift+H/L move; the caller knows the width and sets it before each key. */
  sideJump: number;
  /** Anchor position for visual mode selection. */
  visualAnchor: number;
  /** Waiting for a character after f/F/t/T. */
  pendingFind: FindKind | null;
  /** Last f/F/t/T find — used by ; and , to repeat. */
  lastFind: { char: string; direction: FindKind } | null;
  /** Waiting for a character after r (replace). */
  pendingReplace: boolean;
}

export function createVimState(): VimState {
  return {
    mode: "insert",
    pendingOperator: null,
    pendingOperatorKey: null,
    pendingTextObjectModifier: null,
    pendingKeys: "",
    count: null,
    operatorCount: null,
    sideJump: 1,
    visualAnchor: 0,
    pendingFind: null,
    lastFind: null,
    pendingReplace: false,
  };
}

/** Reset all pending state (count, operator, keys, text object modifier, pending find). */
export function resetPending(vim: VimState): void {
  vim.pendingOperator = null;
  vim.pendingOperatorKey = null;
  vim.pendingTextObjectModifier = null;
  vim.pendingKeys = "";
  vim.count = null;
  vim.operatorCount = null;
  vim.pendingFind = null;
  vim.pendingReplace = false;
  // lastFind is intentionally NOT cleared — ; and , need it across commands
}

/** Shift+H/L are h/l, an eighth of the width at a time. */
export function sideJumpCols(width: number): number {
  return Math.max(1, Math.floor(width / 8));
}

/** Makes the count that of a Shift+H/L. */
export function countJump(vim: VimState): void {
  vim.count = (vim.count ?? 1) * vim.sideJump;
}

/** Whether a command is half-typed (operator, prefix, count, find or replace). */
export function hasPending(vim: VimState): boolean {
  return !!(vim.pendingOperator || vim.pendingTextObjectModifier || vim.pendingKeys
    || vim.count !== null || vim.pendingFind || vim.pendingReplace);
}

// ── Result ─────────────────────────────────────────────────────────

/**
 * What the vim engine returns after processing a key.
 * The caller (focus.ts) decides what to do with each variant.
 */
export type VimResult =
  /** Maps to an existing Action — dispatch through normal system. */
  | { type: "action"; action: Action }
  /** Buffer was edited (operator applied). Caller updates state. */
  | { type: "buffer_edit"; buffer: string; cursor: number; mode?: VimMode }
  /** Cursor moved (motion executed). Caller updates cursorPos. `motion` and
   *  `count` name the motion so the prompt can move j/k by display rows and
   *  keep `$`'s end-of-line column. */
  | { type: "cursor_move"; cursor: number; motion?: string; count?: number }
  /** Mode changed. Optional cursor adjustment (e.g. Esc moves cursor left). */
  | { type: "mode_change"; mode: VimMode; cursor?: number }
  /** Text was yanked — caller copies to clipboard. Cursor stays put.
   *  Linewise yanks (yy, yj, Vy) are put back as whole lines by p/P. */
  | { type: "yank"; text: string; start?: number; linewise?: boolean }
  /** Paste requested — caller reads clipboard, inserts `count` copies at position. */
  | { type: "paste"; position: "after" | "before"; count: number }
  /** Visual selection deleted/changed in prompt. Optional yank text is copied by caller. */
  | { type: "visual_edit"; buffer: string; cursor: number; mode: VimMode; yankText?: string; yankLinewise?: boolean }
  /** Undo/redo requested — caller manages the stack. */
  | { type: "undo" }
  | { type: "redo" }
  /** Engine consumed the key but needs more input (e.g. "d" waiting for motion). */
  | { type: "pending" }
  /** Engine doesn't handle this key — fall through to existing system. */
  | { type: "passthrough" }
  /** Invalid sequence — key consumed, nothing happens. */
  | { type: "noop" };

// ── Range ──────────────────────────────────────────────────────────

/** An inclusive range in the buffer. */
export interface Range {
  start: number;
  end: number;
}

// ── Buffer edit result ─────────────────────────────────────────────

export interface BufferEdit {
  buffer: string;
  cursor: number;
}

// ── Keymap command types ───────────────────────────────────────────

export type VimCommand =
  | { type: "motion"; name: string; jump?: boolean }
  | { type: "operator"; name: string }
  | { type: "mode_change"; mode: VimMode; cursor?: "before" | "after" | "bol" | "eol" }
  | { type: "action"; action: Action }
  | { type: "standalone"; name: string }
  | { type: "noop" };

// ── Keymap entry ───────────────────────────────────────────────────

export interface KeymapEntry {
  mode: VimMode;
  context: VimContext | "*";
  key: string;
  command: VimCommand;
}

// ── Key string conversion ─────────────────────────────────────────

import type { KeyEvent } from "../input";

/** Convert a KeyEvent to the key string used in the keymap. */
export function keyString(key: KeyEvent): string | null {
  if (key.type === "char" && key.char) return key.char;
  if (key.type === "escape") return "escape";
  if (key.type === "enter") return "enter";
  return null;
}
