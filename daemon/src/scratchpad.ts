/**
 * The Scratchpad panel's source: each conversation's `scratchpad.ansi` (shown
 * as drawn), or else its `scratchpad.md`, in its workspace
 * (docs/scratchpad.md). Like Tasks, it rides on the conversation
 * summaries: they carry a short hash of the contents (`scratchpad`), and the
 * contents go to clients separately, keyed by that hash, only when a client
 * lacks them. So a client holding them (from the bootstrap, a change, or its
 * disk cache) paints the card together with the summary, before any open.
 *
 * The index is kept current, cheapest first:
 * - fs.watch on the workspaces of conversations a client follows: a drawing is
 *   read at once, as long as a client can take it; the text a moment later,
 * - a stat every second of those, of running conversations and of ones that
 *   ran in the last half minute (agents write it during turns),
 * - a stat of every workspace's file every half minute (a background command,
 *   an edit by hand).
 * A stat that shows no change reads nothing. The main thread never waits for
 * the disk here: with thousands of workspaces, looking them up can take seconds.
 */

import { watch, type FSWatcher } from "fs";
import { open, readdir, stat } from "fs/promises";
import { join } from "path";
import { DRAWING_MAX_BYTES, drawingHash, isDrawingHash, SCRATCHPAD_MAX_BYTES, scratchpadHash } from "@exocortex/shared/scratchpad";
import { log } from "./log";

export { SCRATCHPAD_MAX_BYTES } from "@exocortex/shared/scratchpad";
export const SCRATCHPAD_FILE = "scratchpad.md";
export const DRAWING_FILE = "scratchpad.ansi";

/** Files a sweep looks up at a time: few, so other work gets the disk and the I/O threads too. */
const SWEEP_PARALLEL = 4;
/** `goneMs`: how long a drawing has to stay blank or missing to count as gone, as a script may be rewriting it. */
const DEFAULT_TIMING = { debounceMs: 100, pollMs: 1_000, sweepMs: 30_000, lingerMs: 30_000, goneMs: 250 };
let timing = DEFAULT_TIMING;

/** Shrink the index's waits in tests; call with no argument to restore them. */
export function setScratchpadTimingForTest(next?: typeof DEFAULT_TIMING): void {
  timing = next ?? DEFAULT_TIMING;
}

/** The file's contents as clients see them: null when missing, unreadable or blank. */
export async function readScratchpad(path: string, maxBytes = SCRATCHPAD_MAX_BYTES): Promise<string | null> {
  try {
    await using file = await open(path, "r");
    if (!(await file.stat()).isFile()) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    let bytes = buffer.subarray(0, bytesRead);
    if (bytesRead > maxBytes) {
      // Cut at the last whole line, so neither a line nor a character is split.
      const newline = bytes.lastIndexOf(0x0a, maxBytes - 1);
      bytes = bytes.subarray(0, newline >= 0 ? newline : 0);
    }
    const text = bytes.toString("utf8");
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

/** What a stat says about the file: changes whenever a write can have changed it. */
async function fileSignature(path: string): Promise<string> {
  try {
    const { ino, size, mtimeMs, ctimeMs } = await stat(path);
    return `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
  } catch {
    return "missing";
  }
}

interface Contents {
  content: string;
  hash: string;
}

interface Entry extends Contents {
  signature: string;
}

interface Watched {
  count: number;
  watcher: FSWatcher | null;
  debounce: ReturnType<typeof setTimeout> | null;
}

export interface ScratchpadIndexDeps {
  /** The directory holding every conversation's workspace, one per conversation id. */
  workspacesDir: () => string;
  /** Conversations running a turn now. */
  activeConversationIds: () => Iterable<string>;
  /** The scratchpad of `convId` changed from the one hashed `previous`: `entry` null when it is gone. */
  onChange: (convId: string, entry: { content: string; hash: string } | null, previous: string | undefined) => void;
  /** Whether a client can take a new drawing of `convId` now; when one can again, `check` looks. Always, without it. */
  takesDrawing?: (convId: string) => boolean;
}

export function createScratchpadIndex(deps: ScratchpadIndexDeps) {
  const entries = new Map<string, Entry>();
  /** Signatures of files that are missing or blank, so a stat is all an unchanged one costs. */
  const empty = new Map<string, string>();
  const watched = new Map<string, Watched>();
  /** Conversations last seen running, and when: polled a while after their turn ends. */
  const lastActive = new Map<string, number>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  let sweeping = false;
  let stopped = false;

  const pathOf = (convId: string, file: string) => join(deps.workspacesDir(), convId, file);

  const stats = async (convId: string) => {
    const [drawing, text] = await Promise.all([fileSignature(pathOf(convId, DRAWING_FILE)), fileSignature(pathOf(convId, SCRATCHPAD_FILE))]);
    return { drawing, text, signature: drawing === "missing" && text === "missing" ? "missing" : `${drawing} ${text}` };
  };
  type Stats = Awaited<ReturnType<typeof stats>>;

  /** What the files hold: the drawing when there is one, else the text. */
  const read = async (convId: string, found: Stats): Promise<Contents | null> => {
    const drawing = found.drawing === "missing" ? null : await readScratchpad(pathOf(convId, DRAWING_FILE), DRAWING_MAX_BYTES);
    if (drawing !== null) return { content: drawing, hash: drawingHash(drawing) };
    const text = found.text === "missing" ? null : await readScratchpad(pathOf(convId, SCRATCHPAD_FILE));
    return text === null ? null : { content: text, hash: scratchpadHash(text) };
  };

  /** Stat the files; read them only when that changed. */
  const update = async (convId: string): Promise<void> => {
    let found = await stats(convId);
    const known = entries.get(convId);
    if (known ? known.signature === found.signature : empty.get(convId) === found.signature) return;
    let contents = await read(convId, found);
    if (isDrawingHash(known?.hash)) {
      for (const until = Date.now() + timing.goneMs; !isDrawingHash(contents?.hash) && Date.now() < until && !stopped;) {
        await Bun.sleep(5);
        found = await stats(convId);
        contents = await read(convId, found);
      }
    }
    if (stopped) return;
    const { signature } = found;
    const entry = entries.get(convId);
    if (contents === null) {
      entries.delete(convId);
      if (signature === "missing") empty.delete(convId);
      else empty.set(convId, signature);
      if (entry) deps.onChange(convId, null, entry.hash);
      return;
    }
    empty.delete(convId);
    if (entry?.hash === contents.hash) {
      entry.signature = signature;
      return;
    }
    entries.set(convId, { signature, ...contents });
    deps.onChange(convId, contents, entry?.hash);
  };

  /** Checks under way. One at a time per conversation, so an older answer never replaces a newer one. */
  const checks = new Map<string, { again: boolean; done: Promise<void> }>();
  const check = (convId: string): Promise<void> => {
    const running = checks.get(convId);
    if (running) {
      running.again = true;
      return running.done;
    }
    const state = { again: false, done: Promise.resolve() };
    checks.set(convId, state);
    state.done = (async () => {
      try {
        do {
          state.again = false;
          await update(convId);
        } while (state.again && !stopped);
      } catch (error) {
        log("debug", `scratchpad: check failed for ${convId}: ${error instanceof Error ? error.message : error}`);
      } finally {
        checks.delete(convId);
      }
    })();
    return state.done;
  };

  /** Every workspace's file; conversations whose workspace is gone lose theirs. */
  const sweep = async (): Promise<void> => {
    if (sweeping) return;
    sweeping = true;
    try {
      const ids = await readdir(deps.workspacesDir()).catch((): string[] => []);
      if (stopped) return;
      const present = new Set(ids);
      // A conversation missing from the list loses its scratchpad: its check finds no file.
      const waiting = [...entries.keys(), ...empty.keys()].filter(convId => !present.has(convId));
      for (const convId of ids) if (!convId.startsWith(".")) waiting.push(convId);
      const next = async () => {
        for (let convId = waiting.pop(); convId !== undefined && !stopped; convId = waiting.pop()) await check(convId);
      };
      await Promise.all(Array.from({ length: SWEEP_PARALLEL }, next));
    } finally {
      sweeping = false;
    }
  };

  const poll = () => {
    const now = Date.now();
    for (const convId of deps.activeConversationIds()) lastActive.set(convId, now);
    for (const [convId, at] of lastActive) {
      if (now - at > timing.lingerMs) lastActive.delete(convId);
      else void check(convId);
    }
    for (const [convId, watch] of watched) {
      if (!lastActive.has(convId)) void check(convId);
      attachWatcher(convId, watch);
    }
  };

  const attachWatcher = (convId: string, entry: Watched) => {
    if (entry.watcher) return;
    try {
      const watcher = watch(join(deps.workspacesDir(), convId), { persistent: false }, (_kind, filename) => {
        // Some platforms omit the name; then any change in the workspace may be it.
        if (filename?.toString() === DRAWING_FILE) {
          if (watched.get(convId) === entry && (deps.takesDrawing?.(convId) ?? true)) void check(convId);
          return;
        }
        if (filename && filename.toString() !== SCRATCHPAD_FILE) return;
        entry.debounce ??= setTimeout(() => {
          entry.debounce = null;
          if (watched.get(convId) === entry) void check(convId);
        }, timing.debounceMs);
      });
      watcher.on("error", () => {
        // The workspace went away (deleted, moved to trash): the poll watches again if it returns.
        watcher.close();
        if (entry.watcher === watcher) entry.watcher = null;
      });
      entry.watcher = watcher;
    } catch {
      // No workspace yet: the poll attaches once it exists.
    }
  };

  return {
    /** Fill the index from every workspace, telling each scratchpad as it is found, and keep it current. Resolves once it is filled. */
    start(): Promise<void> {
      const filled = sweep();
      pollTimer = setInterval(poll, timing.pollMs);
      sweepTimer = setInterval(() => void sweep(), timing.sweepMs);
      (pollTimer as { unref?: () => void }).unref?.();
      (sweepTimer as { unref?: () => void }).unref?.();
      return filled;
    },
    stop(): void {
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      if (sweepTimer) clearInterval(sweepTimer);
      pollTimer = sweepTimer = null;
      for (const entry of watched.values()) {
        entry.watcher?.close();
        if (entry.debounce) clearTimeout(entry.debounce);
      }
      watched.clear();
    },
    /** The hash summaries carry, or undefined without a scratchpad. */
    hash(convId: string): string | undefined {
      return entries.get(convId)?.hash;
    },
    get(convId: string): { content: string; hash: string } | null {
      const entry = entries.get(convId);
      return entry ? { content: entry.content, hash: entry.hash } : null;
    },
    /** Conversations with a scratchpad (tests, the bootstrap). */
    conversationIds(): string[] {
      return [...entries.keys()];
    },
    /** Check one conversation's file now; resolves once a change was told. */
    check,
    /** A client follows the conversation: watch its file closely until the last one leaves. */
    watch(convId: string): void {
      let entry = watched.get(convId);
      if (!entry) {
        entry = { count: 0, watcher: null, debounce: null };
        watched.set(convId, entry);
        attachWatcher(convId, entry);
      }
      entry.count++;
    },
    unwatch(convId: string): void {
      const entry = watched.get(convId);
      if (!entry || --entry.count > 0) return;
      watched.delete(convId);
      entry.watcher?.close();
      if (entry.debounce) clearTimeout(entry.debounce);
    },
    /** Conversations watched closely (tests). */
    watchedConversations(): string[] {
      return [...watched.keys()];
    },
  };
}

export type ScratchpadIndex = ReturnType<typeof createScratchpadIndex>;

let activeIndex: ScratchpadIndex | null = null;

/** The index summaries read (the daemon's one, set by its handler). */
export function setActiveScratchpadIndex(index: ScratchpadIndex | null): void {
  activeIndex = index;
}

/** The summary field for `convId`: its scratchpad's hash, when it has one. */
export function scratchpadSummaryFields(convId: string): { scratchpad?: string } {
  const hash = activeIndex?.hash(convId);
  return hash ? { scratchpad: hash } : {};
}
