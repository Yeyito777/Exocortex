/**
 * Terminal input parser.
 *
 * Converts raw stdin bytes into structured input events
 * (keyboard, mouse, and bracketed paste).
 */

import { StringDecoder } from "node:string_decoder";
import { nextGraphemeEnd } from "./graphemes";

export interface KeyEvent {
  type: "char" | "enter" | "tab" | "backtab" | "backspace" | "delete"
      | "left" | "right" | "home" | "end"
      | "up" | "down"
      | "shift-up" | "shift-down"
      | "ctrl-a" | "ctrl-b" | "ctrl-c" | "ctrl-d" | "ctrl-e" | "ctrl-f"
      | "ctrl-i" | "ctrl-j" | "ctrl-k" | "ctrl-l" | "ctrl-m" | "ctrl-n"
      | "ctrl-o" | "ctrl-p" | "ctrl-q" | "ctrl-r" | "ctrl-s" | "ctrl-u" | "ctrl-v" | "ctrl-w" | "ctrl-y"
      | "ctrl-shift-e" | "ctrl-shift-i" | "ctrl-shift-o" | "ctrl-shift-r"
      /** Focus reporting (CSI ?1004h): the terminal window gained or lost focus. */
      | "focus-in" | "focus-out"
      | "shift-enter"
      | "f14" | "f15" | "f16" | "f17" | "f18" | "f19"
      | "f20" | "f21" | "f22" | "f23" | "f24"
      | "escape"
      | "paste"
      | "unknown";
  char?: string;
  /** Kitty keyboard protocol event type when reported by the terminal. */
  event?: "press" | "repeat" | "release";
  /** For paste events: the full pasted text. */
  text?: string;
}

export interface MouseEvent {
  type: "mouse";
  /** 0=left, 1=middle, 2=right, 3=none (motion only), 64=scroll_up, 65=scroll_down */
  button: number;
  /** 1-based column */
  col: number;
  /** 1-based row */
  row: number;
  action: "press" | "release" | "motion";
  shift: boolean;
  meta: boolean;
  ctrl: boolean;
}

/**
 * st's mode 7778 report (CSI ? 7778 ; mods ; col ; row ~): Shift, Option or
 * Control went down or up with the pointer at (col, row). Not a mouse event:
 * the pointer did not move.
 */
export interface ModifierEvent {
  type: "modifiers";
  /** 1-based column */
  col: number;
  /** 1-based row */
  row: number;
  shift: boolean;
  meta: boolean;
  ctrl: boolean;
}

/** Union of all input events from the terminal. */
export type InputEvent = KeyEvent | MouseEvent | ModifierEvent;

const MODIFIER_REPORT = /^\?7778;(\d+);(\d+);(\d+)$/;

/**
 * CSI u (kitty keyboard protocol) lookup table.
 * Key: the params portion of ESC [ <params> u  (e.g. "109;5")
 * Value: the KeyEvent type it maps to.
 * Codepoints are always lowercase. Shift is in the modifier bits (1-based: 2=shift, 5=ctrl, 6=ctrl+shift).
 */
const CSI_U_MAP: Record<string, KeyEvent["type"]> = {
  // Keys that become ambiguous under kitty keyboard protocol flag 1 (disambiguate).
  // Without these, Enter/Tab/Backspace/Escape go dead on kitty.
  "13":    "enter",           // Enter (CR=13, no modifiers)
  "9":     "tab",             // Tab (HT=9, no modifiers)
  "9;2":   "backtab",         // Shift+Tab
  "127":   "backspace",       // Backspace (DEL=127, no modifiers)
  "27":    "escape",          // Escape (ESC=27, no modifiers)

  // Ctrl+letter keys — kitty sends these as CSI u instead of raw bytes 1-26
  "97;5":  "ctrl-a",         // Ctrl+A (a=97)
  "98;5":  "ctrl-b",         // Ctrl+B (b=98)
  "99;5":  "ctrl-c",         // Ctrl+C (c=99)
  "100;5": "ctrl-d",         // Ctrl+D (d=100)
  "101;5": "ctrl-e",         // Ctrl+E (e=101)
  "102;5": "ctrl-f",         // Ctrl+F (f=102)
  "105;5": "ctrl-i",         // Ctrl+I (i=105); raw 0x09 stays Tab
  "106;5": "ctrl-j",         // Ctrl+J (j=106)
  "107;5": "ctrl-k",         // Ctrl+K (k=107)
  "108;5": "ctrl-l",         // Ctrl+L (l=108)
  "109;5": "ctrl-m",         // Ctrl+M (m=109)
  "110;5": "ctrl-n",         // Ctrl+N (n=110)
  "111;5": "ctrl-o",         // Ctrl+O (o=111)
  "112;5": "ctrl-p",         // Ctrl+P (p=112)
  "113;5": "ctrl-q",         // Ctrl+Q (q=113)
  "114;5": "ctrl-r",         // Ctrl+R (r=114)
  "115;5": "ctrl-s",         // Ctrl+S (s=115)
  "117;5": "ctrl-u",         // Ctrl+U (u=117)
  "118;5": "ctrl-v",         // Ctrl+V (v=118)
  "119;5": "ctrl-w",         // Ctrl+W (w=119)
  "121;5": "ctrl-y",         // Ctrl+Y (y=121)

  // Modified keys — only distinguishable via CSI u
  "101;6": "ctrl-shift-e",   // Ctrl+Shift+E (e=101)
  "105;6": "ctrl-shift-i",   // Ctrl+Shift+I (i=105)
  "111;6": "ctrl-shift-o",   // Ctrl+Shift+O (o=111)
  "114;6": "ctrl-shift-r",   // Ctrl+Shift+R (r=114)
  "13;2":  "shift-enter",    // Shift+Enter (CR=13, shift=2)
};

const KITTY_EVENT_TYPES: Record<string, NonNullable<KeyEvent["event"]>> = {
  "1": "press",
  "2": "repeat",
  "3": "release",
};

function decodeCodepoints(textField: string | undefined): string | null {
  if (!textField) return null;
  const chars: string[] = [];
  for (const part of textField.split(":")) {
    const cp = parseInt(part, 10);
    if (!Number.isFinite(cp)) return null;
    try {
      chars.push(String.fromCodePoint(cp));
    } catch {
      return null;
    }
  }
  return chars.join("");
}

function csiUKeyType(keyCode: number, modifiers: number): KeyEvent["type"] | null {
  if (keyCode === 13 && modifiers === 1) return "enter";
  if (keyCode === 13 && modifiers === 2) return "shift-enter";
  if (keyCode === 9 && modifiers === 1) return "tab";
  if (keyCode === 9 && modifiers === 2) return "backtab";
  if ((keyCode === 127 || keyCode === 8) && (modifiers === 1 || modifiers === 2)) return "backspace";
  if (keyCode === 27 && modifiers === 1) return "escape";
  if (modifiers === 5) {
    switch (keyCode) {
      case 97: return "ctrl-a";
      case 98: return "ctrl-b";
      case 99: return "ctrl-c";
      case 100: return "ctrl-d";
      case 101: return "ctrl-e";
      case 102: return "ctrl-f";
      case 105: return "ctrl-i";
      case 106: return "ctrl-j";
      case 107: return "ctrl-k";
      case 108: return "ctrl-l";
      case 109: return "ctrl-m";
      case 110: return "ctrl-n";
      case 111: return "ctrl-o";
      case 112: return "ctrl-p";
      case 113: return "ctrl-q";
      case 114: return "ctrl-r";
      case 115: return "ctrl-s";
      case 117: return "ctrl-u";
      case 118: return "ctrl-v";
      case 119: return "ctrl-w";
      case 121: return "ctrl-y";
    }
  }
  if (keyCode === 101 && modifiers === 6) return "ctrl-shift-e";
  if (keyCode === 105 && modifiers === 6) return "ctrl-shift-i";
  if (keyCode === 111 && modifiers === 6) return "ctrl-shift-o";
  if (keyCode === 114 && modifiers === 6) return "ctrl-shift-r";
  return null;
}

/** Kitty keypad keys (numbers in the Unicode private-use area) sent without text. */
const KITTY_KEYPAD_CHARS: Record<number, string> = {
  57399: "0", 57400: "1", 57401: "2", 57402: "3", 57403: "4",
  57404: "5", 57405: "6", 57406: "7", 57407: "8", 57408: "9",
  57409: ".", 57410: "/", 57411: "*", 57412: "-", 57413: "+", 57415: "=", 57416: ",",
};
const KITTY_KEYPAD_KEYS: Record<number, KeyEvent["type"]> = {
  57417: "left", 57418: "right", 57419: "up", 57420: "down",
  57423: "home", 57424: "end", 57426: "delete",
};
const KITTY_KP_ENTER = 57414;

/** Kitty reports keys without a Unicode character (Shift, Caps Lock, F13…) in the private-use area. */
function isPrivateUseCodepoint(cp: number): boolean {
  return cp >= 0xE000 && cp <= 0xF8FF;
}

function parseCsiU(params: string): KeyEvent | null {
  const legacyType = CSI_U_MAP[params];
  if (legacyType) return { type: legacyType };

  const fields = params.split(";");
  const keyCode = parseInt((fields[0] ?? "").split(":")[0], 10);
  if (!Number.isFinite(keyCode)) return null;

  const modifierParts = (fields[1] ?? "1").split(":");
  const modifiers = parseInt(modifierParts[0] || "1", 10);
  if (!Number.isFinite(modifiers)) return null;
  const event = KITTY_EVENT_TYPES[modifierParts[1] ?? "1"] ?? "press";

  const keyType = csiUKeyType(keyCode === KITTY_KP_ENTER ? 13 : keyCode, modifiers)
    ?? (modifiers === 1 ? KITTY_KEYPAD_KEYS[keyCode] : undefined);
  if (keyType) return { type: keyType, event };

  // With "report all keys as escape codes" + "associated text", printable
  // input arrives as CSI u rather than raw UTF-8. Prefer the associated text
  // payload when present, and fall back to the key code for plain characters.
  // Other functional keys (modifiers, locks, F13+, media) are not text.
  const plain = modifiers === 1 || modifiers === 2;
  const text = decodeCodepoints(fields[2])
    ?? (plain ? KITTY_KEYPAD_CHARS[keyCode] : undefined)
    ?? (plain && !isPrivateUseCodepoint(keyCode) ? String.fromCodePoint(keyCode) : null);
  if (text) return { type: "char", char: text, event };
  return null;
}

/**
 * Legacy CSI keys: ESC [ <number> ; <modifiers>[:<event>] <final>. The kitty
 * protocol reports repeats and releases of arrows, Home/End and ~ keys with
 * these parameters (a repeated Left is ESC [ 1;1:2 D). Only the modifier
 * combinations below are keys; others (Ctrl+Left, …) stay unmapped.
 */
function parseCsiKey(params: string, final: string): KeyEvent | null {
  const match = /^(\d*)(?:;(\d*)(?::(\d+))?)?$/.exec(params);
  if (!match) return null;
  const number = match[1] ? parseInt(match[1], 10) : 1;
  const modifiers = match[2] ? parseInt(match[2], 10) : 1;
  const event = match[3] === undefined ? undefined : KITTY_EVENT_TYPES[match[3]];
  if (match[3] !== undefined && !event) return null;
  const type = csiKeyType(number, modifiers, final);
  if (!type) return null;
  return event ? { type, event } : { type };
}

function csiKeyType(number: number, modifiers: number, final: string): KeyEvent["type"] | null {
  if (final === "~") {
    if (modifiers === 1) {
      switch (number) {
        case 1: return "home";
        case 3: return "delete";
        case 4: return "end";
      }
    }
    // Function keys F17-F24: CSI NN;2~ (st maps Ctrl+4 through Ctrl+-)
    if (modifiers === 2) {
      switch (number) {
        case 15: return "f17";
        case 17: return "f18";
        case 18: return "f19";
        case 19: return "f20";
        case 20: return "f21";
        case 21: return "f22";
        case 23: return "f23";
        case 24: return "f24";
      }
    }
    return null;
  }
  if (number !== 1) return null;
  if (modifiers === 1) {
    switch (final) {
      case "A": return "up";
      case "B": return "down";
      case "C": return "right";
      case "D": return "left";
      case "H": return "home";
      case "F": return "end";
      case "Z": return "backtab";
      case "I": return "focus-in";
      case "O": return "focus-out";
    }
  }
  // Function keys F14-F16: CSI 1;2Q/R/S (Shift+F1/F2/F3 — st maps Ctrl+1/2/3).
  // Shift+Up/Down: CSI 1;2A/B.
  if (modifiers === 2) {
    switch (final) {
      case "A": return "shift-up";
      case "B": return "shift-down";
      case "Q": return "f14";
      case "R": return "f15";
      case "S": return "f16";
    }
  }
  return null;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Accumulates stdin chunks across bracketed-paste boundaries.
 *
 * Terminals wrap pasted text in \x1b[200~ … \x1b[201~, but large
 * pastes arrive in multiple stdin chunks. Without buffering, chunks
 * after the first are parsed as individual keystrokes — newlines
 * become Enter (submit). This class holds data until the paste-end
 * marker arrives, then releases the complete buffer for parsing.
 */
export class PasteBuffer {
  private decoder = new StringDecoder("utf8");
  private buf = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Safety timeout (ms) — flush incomplete paste so the UI never locks up. */
  private static TIMEOUT = 2000;

  /**
   * @param onFlush Called when the safety timeout fires and buffered
   *   data must be flushed. Without this the UI would lock up if the
   *   paste-end marker never arrives.
   */
  constructor(private onFlush: (data: string) => void) {}

  /**
   * Feed a stdin chunk. Returns the string to parse now, or null if
   * we're still accumulating a multi-chunk paste.
   */
  feed(data: Buffer): string | null {
    this.buf += this.decoder.write(data);

    // Not inside a paste — return immediately
    const startIdx = this.buf.indexOf(PASTE_START);
    if (startIdx === -1) return this.drain();

    // Inside a paste — do we have the end marker yet?
    if (this.buf.indexOf(PASTE_END, startIdx) !== -1) return this.drain();

    // Still waiting for paste end — start/reset the safety timeout
    this.resetTimer();
    return null;
  }

  /** Clear the buffer and return its contents, or null if empty. */
  private drain(flushDecoder = false): string | null {
    if (flushDecoder) this.buf += this.decoder.end();
    if (!this.buf) return null;
    const out = this.buf;
    this.buf = "";
    this.clearTimer();
    return out;
  }

  private resetTimer(): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      const data = this.drain(true);
      if (data) this.onFlush(data);
    }, PasteBuffer.TIMEOUT);
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }
}

/**
 * SGR mouse button mask: extracts the button number from the Pb field.
 * Bits 0-1 = button (0=left, 1=middle, 2=right, 3=none).
 * Bits 6-7 = high button bits (64=scroll up, 65=scroll down).
 * Bits 2-5 are modifiers/motion and are masked off.
 */
const SGR_BUTTON_MASK = 0x43;

export function parseInput(data: Buffer | string): InputEvent[] {
  const events: InputEvent[] = [];
  const str = typeof data === "string" ? data : data.toString("utf-8");
  let i = 0;

  while (i < str.length) {
    // Bracketed paste: everything between \x1b[200~ and \x1b[201~ is one paste event
    if (str.startsWith(PASTE_START, i)) {
      i += PASTE_START.length;
      const endIdx = str.indexOf(PASTE_END, i);
      if (endIdx !== -1) {
        events.push({ type: "paste", text: str.slice(i, endIdx) });
        i = endIdx + PASTE_END.length;
      } else {
        // No closing bracket — treat rest as paste
        events.push({ type: "paste", text: str.slice(i) });
        i = str.length;
      }
      continue;
    }

    const code = str.charCodeAt(i);

    // Tab
    if (code === 9)  { events.push({ type: "tab" }); i++; continue; }
    // Ctrl keys (byte order)
    if (code === 1)  { events.push({ type: "ctrl-a" }); i++; continue; }
    if (code === 2)  { events.push({ type: "ctrl-b" }); i++; continue; }
    if (code === 3)  { events.push({ type: "ctrl-c" }); i++; continue; }
    if (code === 4)  { events.push({ type: "ctrl-d" }); i++; continue; }
    if (code === 5)  { events.push({ type: "ctrl-e" }); i++; continue; }
    if (code === 6)  { events.push({ type: "ctrl-f" }); i++; continue; }
    if (code === 11) { events.push({ type: "ctrl-k" }); i++; continue; }
    if (code === 12) { events.push({ type: "ctrl-l" }); i++; continue; }
    if (code === 14) { events.push({ type: "ctrl-n" }); i++; continue; }
    if (code === 15) { events.push({ type: "ctrl-o" }); i++; continue; }
    if (code === 16) { events.push({ type: "ctrl-p" }); i++; continue; }
    if (code === 17) { events.push({ type: "ctrl-q" }); i++; continue; }
    if (code === 18) { events.push({ type: "ctrl-r" }); i++; continue; }
    if (code === 19) { events.push({ type: "ctrl-s" }); i++; continue; }
    if (code === 21) { events.push({ type: "ctrl-u" }); i++; continue; }
    if (code === 22) { events.push({ type: "ctrl-v" }); i++; continue; }
    if (code === 23) { events.push({ type: "ctrl-w" }); i++; continue; }
    if (code === 25) { events.push({ type: "ctrl-y" }); i++; continue; }
    // Ctrl+J (LF) — distinct from Enter
    if (code === 10) { events.push({ type: "ctrl-j" }); i++; continue; }
    // Enter (CR)
    if (code === 13) { events.push({ type: "enter" }); i++; continue; }
    // Backspace
    if (code === 127 || code === 8) { events.push({ type: "backspace" }); i++; continue; }
    // Escape sequences
    if (code === 27) {
      // Bare escape
      if (i + 1 >= str.length) { events.push({ type: "escape" }); i++; continue; }
      if (str[i + 1] === "[") {
        // SGR mouse: ESC [ < Pb ; Px ; Py M  (press) or  ESC [ < Pb ; Px ; Py m  (release)
        if (str[i + 2] === "<") {
          const mEnd = str.indexOf("M", i + 3);
          const mEndR = str.indexOf("m", i + 3);
          // Pick whichever comes first (M=press, m=release)
          let endPos = -1;
          let isRelease = false;
          if (mEnd !== -1 && (mEndR === -1 || mEnd < mEndR)) { endPos = mEnd; isRelease = false; }
          else if (mEndR !== -1) { endPos = mEndR; isRelease = true; }
          if (endPos !== -1) {
            const parts = str.slice(i + 3, endPos).split(";");
            if (parts.length === 3) {
              const cb = parseInt(parts[0], 10);
              const cx = parseInt(parts[1], 10);
              const cy = parseInt(parts[2], 10);
              const isMotion = !!(cb & 32);
              const button = cb & SGR_BUTTON_MASK;
              events.push({
                type: "mouse",
                button,
                col: cx,
                row: cy,
                action: isRelease ? "release" : isMotion ? "motion" : "press",
                shift: !!(cb & 4),
                meta: !!(cb & 8),
                ctrl: !!(cb & 16),
              });
              i = endPos + 1;
              continue;
            }
          }
        }

        // Parse full CSI sequence: ESC [ <params> <final byte>
        // Find the end of the sequence (final byte is 0x40-0x7E)
        let j = i + 2;
        while (j < str.length && (str.charCodeAt(j) < 0x40 || str.charCodeAt(j) > 0x7E)) j++;
        if (j < str.length) {
          const params = str.slice(i + 2, j);
          const final = str[j];
          const seqLen = j - i + 1;

          // CSI u (kitty/st extended keys): ESC [ <keycode> ; <modifiers> u
          // Keycodes are lowercase codepoints. Shift is in the modifier bits.
          if (final === "u") {
            const csiuEvent = parseCsiU(params);
            if (csiuEvent) { events.push(csiuEvent); i += seqLen; continue; }
            // Unknown CSI u — skip
            i += seqLen;
            continue;
          }

          // st's modifier change report (mode 7778).
          const modifiers = final === "~" ? MODIFIER_REPORT.exec(params) : null;
          if (modifiers) {
            const mods = parseInt(modifiers[1], 10);
            events.push({
              type: "modifiers",
              col: parseInt(modifiers[2], 10),
              row: parseInt(modifiers[3], 10),
              shift: !!(mods & 1),
              meta: !!(mods & 2),
              ctrl: !!(mods & 4),
            });
            i += seqLen;
            continue;
          }

          // Standard CSI sequences (arrows, Home/End, Delete, F14-F24)
          const csiEvent = parseCsiKey(params, final);
          if (csiEvent) { events.push(csiEvent); i += seqLen; continue; }

          // Unknown CSI — skip the full sequence
          i += seqLen;
          continue;
        }
      }
      events.push({ type: "escape" });
      i++;
      continue;
    }
    // Regular character. Consume the whole grapheme cluster so emoji and
    // composed characters arrive at the editor as one user-visible glyph.
    if (code >= 32) {
      const end = nextGraphemeEnd(str, i);
      events.push({ type: "char", char: str.slice(i, end) });
      i = end;
      continue;
    }
    // Unknown control character
    events.push({ type: "unknown" });
    i++;
  }

  return events;
}
