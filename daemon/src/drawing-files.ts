/**
 * The attached .ansi drawings clients have on screen (docs/inline-images.md):
 * each goes to the client that named it (`watch_drawings`), and again when its
 * file changes. Without a file (deleted, an older attachment of it, a chat
 * from elsewhere) the copy stored when it was attached is sent, once.
 *
 * There is no set rate: a client gets the next drawing as soon as it showed
 * the last (`drawings_shown`). One more is on its way meanwhile, so a slow
 * link isn't idle between them, and while no client can take one the file
 * isn't read either.
 */

import { watch, type FSWatcher } from "fs";
import { stat } from "fs/promises";
import { basename, dirname, isAbsolute } from "path";
import type { AttachedDrawingEvent, WatchedDrawing } from "@exocortex/shared/protocol";
import { DRAWING_MAX_BYTES, drawingHash } from "@exocortex/shared/scratchpad";
import { findStoredDrawing } from "./attachments";
import { isDrawingPath } from "./drawing-attachments";
import { readScratchpad } from "./scratchpad";

const UNDER_WAY = 2;
/** More than a client ever has on screen. */
const MAX_WATCHED = 64;
/** `pollMs`: between looks at a file whose changes may go untold. `goneMs`: how long it has to stay blank or missing to count as gone, as a script may be rewriting it. */
const DEFAULT_TIMING = { pollMs: 1_000, goneMs: 250 };

interface Contents {
  content: string;
  hash: string;
}

interface View<Client> {
  client: Client;
  key: string;
  id: string;
  file: File<Client> | null;
  /** Hash of what the client last got. */
  sent?: string;
  unshown: number;
}

interface File<Client> {
  path: string;
  views: Set<View<Client>>;
  watcher: FSWatcher | null;
  signature: string | null;
  contents: Contents | null;
  checking: boolean;
  again: boolean;
}

export function createDrawingFiles<Client extends object>(deps: {
  send: (client: Client, event: AttachedDrawingEvent) => void;
  timing?: typeof DEFAULT_TIMING;
}) {
  const timing = deps.timing ?? DEFAULT_TIMING;
  const views = new Map<Client, Map<string, View<Client>>>();
  const files = new Map<string, File<Client>>();
  let poll: ReturnType<typeof setInterval> | null = null;

  const live = (view: View<Client>) => views.get(view.client)?.get(view.key) === view;
  const takes = (view: View<Client>) => view.unshown < UNDER_WAY;
  const send = (view: View<Client>, contents: Contents | null) => {
    const hash = contents?.hash ?? "";
    if (view.sent === hash || !live(view)) return;
    view.sent = hash;
    view.unshown++;
    deps.send(view.client, { type: "attached_drawing", key: view.key, content: contents?.content ?? null, hash });
  };
  const sendStored = async (view: View<Client>) => {
    const path = findStoredDrawing(view.id);
    const content = path && await readScratchpad(path, DRAWING_MAX_BYTES);
    if (!view.file?.contents) send(view, content ? { content, hash: drawingHash(content) } : null);
  };

  const signature = async (path: string) => {
    try {
      const { ino, size, mtimeMs, ctimeMs } = await stat(path);
      return `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
    } catch {
      return "missing";
    }
  };
  const read = async (file: File<Client>): Promise<void> => {
    let found = await signature(file.path);
    if (found === file.signature) return;
    let content = await readScratchpad(file.path, DRAWING_MAX_BYTES);
    if (file.contents) {
      for (const until = Date.now() + timing.goneMs; content === null && Date.now() < until && files.get(file.path) === file;) {
        await Bun.sleep(5);
        found = await signature(file.path);
        content = await readScratchpad(file.path, DRAWING_MAX_BYTES);
      }
    }
    file.signature = found;
    file.contents = content === null ? null : { content, hash: drawingHash(content) };
  };
  /** Read the file if it changed, then give it to the clients that can take it. */
  const check = async (file: File<Client>): Promise<void> => {
    file.again = true;
    if (file.checking) return;
    file.checking = true;
    try {
      while (file.again && files.get(file.path) === file) {
        file.again = false;
        await read(file);
        for (const view of file.views) {
          if (!takes(view)) continue;
          if (file.contents) send(view, file.contents);
          else await sendStored(view);
        }
      }
    } finally {
      file.checking = false;
    }
  };

  const attachWatcher = (file: File<Client>) => {
    if (file.watcher) return;
    try {
      // The directory: a file written by renaming another over it is a new one.
      const name = basename(file.path);
      const watcher = watch(dirname(file.path), { persistent: false }, (_kind, changed) => {
        if (changed && changed.toString() !== name) return;
        if ([...file.views].some(takes)) void check(file);
      });
      watcher.on("error", () => {
        watcher.close();
        if (file.watcher === watcher) file.watcher = null;
      });
      file.watcher = watcher;
    } catch {
      // No such directory now: the poll tries again.
    }
  };

  const remove = (view: View<Client>) => {
    const { file } = view;
    if (!file) return;
    file.views.delete(view);
    if (file.views.size > 0) return;
    file.watcher?.close();
    files.delete(file.path);
    if (files.size === 0 && poll) {
      clearInterval(poll);
      poll = null;
    }
  };

  const add = (client: Client, { key, id, path, have }: WatchedDrawing): View<Client> => {
    const view: View<Client> = { client, key, id, file: null, sent: have, unshown: 0 };
    if (!path || !isAbsolute(path) || !isDrawingPath(path)) return view;
    let file = files.get(path);
    if (!file) {
      file = { path, views: new Set(), watcher: null, signature: null, contents: null, checking: false, again: false };
      files.set(path, file);
      attachWatcher(file);
      poll ??= setInterval(() => {
        for (const file of files.values()) {
          attachWatcher(file);
          void check(file);
        }
      }, timing.pollMs);
    }
    file.views.add(view);
    view.file = file;
    return view;
  };

  const forget = (client: Client) => {
    for (const view of views.get(client)?.values() ?? []) remove(view);
    views.delete(client);
  };

  return {
    /** The drawings `client` wants now, in place of the ones before. */
    watch(client: Client, drawings: readonly WatchedDrawing[]): void {
      const before = views.get(client) ?? new Map<string, View<Client>>();
      const now = new Map<string, View<Client>>();
      views.set(client, now);
      for (const drawing of drawings.slice(0, MAX_WATCHED)) {
        const kept = before.get(drawing.key);
        if (kept) {
          before.delete(drawing.key);
          now.set(drawing.key, kept);
          continue;
        }
        const view = add(client, drawing);
        now.set(drawing.key, view);
        void (view.file ? check(view.file) : sendStored(view));
      }
      for (const view of before.values()) remove(view);
      if (now.size === 0) views.delete(client);
    },
    /** `client` showed the drawings sent under these keys, one for each time a key is there. */
    shown(client: Client, keys: readonly string[]): void {
      const waiting = new Set<File<Client>>();
      for (const key of keys) {
        const view = views.get(client)?.get(key);
        if (!view) continue;
        view.unshown = Math.max(0, view.unshown - 1);
        if (view.file) waiting.add(view.file);
      }
      // What was drawn while it could take no more.
      for (const file of waiting) void check(file);
    },
    forget,
    stop(): void {
      for (const client of [...views.keys()]) forget(client);
    },
    /** Files followed now (tests). */
    files: () => [...files.keys()],
  };
}
