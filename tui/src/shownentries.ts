/**
 * Entries kept by the caches (viewcache.ts, history-cache.ts) are immutable;
 * what is on screen is not (tool output filled in, live text appended). So the
 * caches hand the UI its own block objects, reusing them where possible
 * so a reopened conversation finds its rendered blocks again in the
 * renderer's caches keyed by block object.
 */
import { decodeLiveBlocks } from "@exocortex/shared/live-delta";
import type { Block } from "./messages";
import type { DisplayEntry, LiveBlocksDelta } from "./protocol";
import type { HistoryPageEvent, LoadedEvent } from "./viewcache";

const shownBlocks = new WeakMap<Block, Block>();
const keptEntries = new WeakMap<DisplayEntry, DisplayEntry>();

function sameFields(a: Block, b: Block): boolean {
  const left = a as unknown as Record<string, unknown>, right = b as unknown as Record<string, unknown>;
  for (const key in left) if (left[key] !== right[key]) return false;
  for (const key in right) if (!(key in left)) return false;
  return true;
}

function shownBlock(kept: Block): Block {
  // A compact result may acquire a large body and rendered rows in the UI.
  // Keeping that copy here would pin both for the lifetime of the empty
  // placeholder, even though a filled copy cannot be reused on reopen.
  if (kept.type === "tool_result" && kept.output === "") return { ...kept };
  const shown = shownBlocks.get(kept);
  if (shown && sameFields(kept, shown)) return shown;
  const copy = { ...kept };
  shownBlocks.set(kept, copy);
  return copy;
}

/** `kept` as the UI may show and change it. */
export function shownEntries(kept: DisplayEntry[]): DisplayEntry[] {
  return kept.map(entry => {
    const shown = entry.type === "ai" ? { ...entry, blocks: entry.blocks.map(shownBlock) } : { ...entry };
    keptEntries.set(shown, entry);
    return shown;
  });
}

/** A page the caches keep, as the UI may show and change it. */
export function shownPage<T extends LoadedEvent | HistoryPageEvent>(page: T): T {
  const live = page.type === "conversation_loaded" ? page.pendingAI : undefined;
  return {
    ...page,
    entries: shownEntries(page.entries),
    // A running turn's blocks grow in place as it streams.
    ...(live ? { pendingAI: { ...live, blocks: ownBlocks(live.blocks), metadata: live.metadata ? { ...live.metadata } : live.metadata } } : {}),
  };
}

export function ownBlocks(blocks: Block[]): Block[] {
  return blocks.map(block => ({ ...block }));
}

/** Whether two pages hold the same entries, by identity where the caches share them, else by content. */
export function sameEntries(a: DisplayEntry[], b: DisplayEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => {
    const left = keptEntries.get(entry) ?? entry, right = keptEntries.get(b[index]!) ?? b[index]!;
    return left === right || JSON.stringify(left) === JSON.stringify(right);
  });
}

const sizes = new WeakMap<object, number>();

/** Approximate UTF-8 JSON bytes without serializing or escaping the strings. */
export function jsonSize(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value) + 2;
  if (typeof value !== "object" || value === null) return 6;
  let size = 2;
  if (Array.isArray(value)) for (const item of value) size += jsonSize(item) + 1;
  else for (const key in value) size += key.length + 4 + jsonSize((value as Record<string, unknown>)[key]);
  return size;
}

/** jsonSize of something immutable, remembered. */
export function keptSize(kept: object): number {
  let size = sizes.get(kept);
  if (size === undefined) sizes.set(kept, size = jsonSize(kept));
  return size;
}

/** Measuring the entire growing text would flatten it afresh for every
 * watched push. An extension changes only the bytes at the end. */
export function decodeKeptBlocks(base: Block[], delta: LiveBlocksDelta, blocks: Block[]): Block[] {
  const out = decodeLiveBlocks(base, delta, blocks);
  if (delta.extend !== undefined) {
    const prior = base[delta.keep]!;
    // Two lone surrogate replacements (3 bytes each) become one 4-byte scalar.
    const paired = /^[\uDC00-\uDFFF]/.test(delta.extend) && (prior.type === "text" || prior.type === "thinking")
      && /[\uD800-\uDBFF]$/.test(prior.text);
    sizes.set(out[delta.keep]!, keptSize(prior) + Buffer.byteLength(delta.extend) - (paired ? 2 : 0));
  }
  return out;
}

/** The size of a page's entries, each remembered: pages share most of theirs. */
export function entriesSize(kept: DisplayEntry[]): number {
  return kept.reduce((total, entry) => total + keptSize(entry) + 1, 2);
}
