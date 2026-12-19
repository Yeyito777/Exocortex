/**
 * Announced usage resets: a reset of a provider's weekly limit that its staff
 * announced ahead of time ("reset landing tomorrow by 4pm PST"). Someone (an
 * agent watching the announcements) records it with `announce_reset`; it rides
 * on that provider's `usage_update` as `announcedReset`, so clients show it
 * beside the weekly bar.
 *
 * It clears itself once the reset lands (the weekly window restarts well
 * before it was due, or its usage drops sharply), or ANNOUNCED_RESET_GRACE_MS
 * after the announced time passes without one. Kept in the instance's data
 * directory across restarts.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { dataDir } from "@exocortex/shared/paths";
import { isProviderId, type AnnouncedReset, type ProviderId, type UsageData } from "./messages";
import { log } from "./log";

/** How long an announcement outlives its time when no reset is seen. */
export const ANNOUNCED_RESET_GRACE_MS = 6 * 60 * 60 * 1000;
/** The latest an announced time may be. */
const MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
/** A weekly window only counts as reset early while it had at least this long left. */
const EARLY_MARGIN_MS = 30 * 60 * 1000;
/** A restarted window's end jumps about a week later; reads jitter it by a minute or so. */
const RESET_MOVE_MS = 6 * 60 * 60 * 1000;
/** A drop of this many points of the weekly limit (percent of capacity) is a reset. */
const UTILIZATION_DROP = 15;
export const MAX_URL_LENGTH = 500;
export const MAX_NOTE_LENGTH = 200;

/** The weekly window as last seen, to compare the next reading against. */
interface WeeklyReading {
  /** Percent of capacity, 0–100. */
  pct: number;
  capacity: number;
  resetsAt: number | null;
}

interface Entry {
  reset: AnnouncedReset;
  last: WeeklyReading | null;
}

export interface AnnouncedResetStoreOptions {
  /** The JSON file (default: `<dataDir>/announced-resets.json`); null keeps it in memory only. */
  path?: string | null;
  now?: () => number;
  /** Called (asynchronously) after an announcement is set, cleared or expires. */
  onChange?: (provider: ProviderId) => void;
}

export interface AnnouncedResetInput {
  landsBy: number;
  url?: string | null;
  note?: string | null;
}

/** Checks an `announce_reset` request; returns the error to send, or null. */
export function validateAnnouncedReset(input: AnnouncedResetInput, now: number): string | null {
  if (typeof input.landsBy !== "number" || !Number.isFinite(input.landsBy)) return "landsBy must be a time in ms since the epoch.";
  if (input.landsBy + ANNOUNCED_RESET_GRACE_MS <= now) return "That time has already passed.";
  if (input.landsBy > now + MAX_AHEAD_MS) return "That time is more than 30 days away.";
  if (input.url != null) {
    if (typeof input.url !== "string" || !/^https?:\/\/\S+$/.test(input.url)) return "url must be an http(s) URL.";
    if (input.url.length > MAX_URL_LENGTH) return `url is longer than ${MAX_URL_LENGTH} characters.`;
  }
  if (input.note != null) {
    if (typeof input.note !== "string") return "note must be text.";
    if (input.note.length > MAX_NOTE_LENGTH) return `note is longer than ${MAX_NOTE_LENGTH} characters.`;
  }
  return null;
}

function weeklyReading(usage: UsageData | null | undefined): WeeklyReading | null {
  const week = usage?.sevenDay;
  if (!week || typeof week.utilization !== "number" || !Number.isFinite(week.utilization)) return null;
  const capacity = usage.capacity && usage.capacity > 0 ? usage.capacity : 100;
  return { pct: (week.utilization / capacity) * 100, capacity, resetsAt: week.resetsAt };
}

/**
 * Whether the weekly window reset between two readings ahead of schedule:
 * it was not due for a while yet, and then its end moved about a week later
 * or its usage fell sharply (the same test as the reset tracker's).
 */
export function weeklyResetLanded(previous: WeeklyReading, current: WeeklyReading, now: number): boolean {
  if (previous.resetsAt === null || now >= previous.resetsAt - EARLY_MARGIN_MS) return false;
  if (current.resetsAt !== null && current.resetsAt > previous.resetsAt + RESET_MOVE_MS) return true;
  return current.capacity === previous.capacity && current.pct < previous.pct - UTILIZATION_DROP;
}

function cleanReset(value: unknown): AnnouncedReset | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.landsBy !== "number" || !Number.isFinite(raw.landsBy)) return null;
  return {
    landsBy: raw.landsBy,
    setAt: typeof raw.setAt === "number" ? raw.setAt : raw.landsBy,
    ...(typeof raw.url === "string" && raw.url ? { url: raw.url } : {}),
    ...(typeof raw.note === "string" && raw.note ? { note: raw.note } : {}),
  };
}

export function createAnnouncedResetStore(options: AnnouncedResetStoreOptions = {}) {
  const path = options.path === undefined ? join(dataDir(), "announced-resets.json") : options.path;
  const now = options.now ?? Date.now;
  const entries = new Map<ProviderId, Entry>();
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;

  const notify = (provider: ProviderId) => {
    const onChange = options.onChange;
    if (onChange) queueMicrotask(() => onChange(provider));
  };

  function save(): void {
    if (!path) return;
    const data: Record<string, unknown> = {};
    for (const [provider, entry] of entries) data[provider] = { ...entry.reset, ...(entry.last ? { last: entry.last } : {}) };
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
      renameSync(tmp, path);
    } catch (err) {
      log("warn", `announced-resets: could not save ${path}: ${err instanceof Error ? err.message : err}`);
    }
  }

  function load(): void {
    if (!path || !existsSync(path)) return;
    try {
      const data = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      for (const [provider, value] of Object.entries(data ?? {})) {
        const reset = cleanReset(value);
        if (!isProviderId(provider) || !reset) continue;
        const last = (value as { last?: WeeklyReading }).last;
        entries.set(provider, {
          reset,
          last: last && typeof last.pct === "number" && typeof last.capacity === "number" ? { pct: last.pct, capacity: last.capacity, resetsAt: typeof last.resetsAt === "number" ? last.resetsAt : null } : null,
        });
      }
    } catch (err) {
      log("warn", `announced-resets: could not read ${path}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Drops announcements past their grace time; true if any went. */
  function expire(): boolean {
    const t = now();
    let changed = false;
    for (const [provider, entry] of entries) {
      if (entry.reset.landsBy + ANNOUNCED_RESET_GRACE_MS > t) continue;
      entries.delete(provider);
      changed = true;
      log("info", `announced-resets: ${provider} reset announced for ${new Date(entry.reset.landsBy).toISOString()} never showed; cleared`);
      notify(provider);
    }
    if (changed) save();
    return changed;
  }

  function scheduleExpiry(): void {
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = null;
    let next = Infinity;
    for (const entry of entries.values()) next = Math.min(next, entry.reset.landsBy + ANNOUNCED_RESET_GRACE_MS);
    if (next === Infinity) return;
    // setTimeout overflows past ~24.8 days; a long wait re-arms on the way.
    const delay = Math.min(Math.max(0, next - now()) + 1000, 2 ** 31 - 1);
    expiryTimer = setTimeout(() => { expire(); scheduleExpiry(); }, delay);
    expiryTimer.unref?.();
  }

  load();
  expire();
  scheduleExpiry();

  function get(provider: ProviderId): AnnouncedReset | null {
    const entry = entries.get(provider);
    if (!entry) return null;
    if (entry.reset.landsBy + ANNOUNCED_RESET_GRACE_MS <= now()) { expire(); scheduleExpiry(); return null; }
    return entry.reset;
  }

  function observe(provider: ProviderId, usage: UsageData | null | undefined): void {
    const entry = entries.get(provider);
    if (!entry) return;
    const current = weeklyReading(usage);
    if (!current) return;
    const previous = entry.last;
    const same = previous && previous.pct === current.pct && previous.capacity === current.capacity && previous.resetsAt === current.resetsAt;
    if (same) return;
    if (previous && weeklyResetLanded(previous, current, now())) {
      entries.delete(provider);
      log("info", `announced-resets: ${provider} weekly reset landed (${Math.round(previous.pct)}% -> ${Math.round(current.pct)}%); cleared`);
      save();
      scheduleExpiry();
      notify(provider);
      return;
    }
    entry.last = current;
    save();
  }

  return {
    /** Records (or replaces) the provider's announcement. Validate first. */
    set(provider: ProviderId, input: AnnouncedResetInput): AnnouncedReset {
      const reset: AnnouncedReset = {
        landsBy: input.landsBy,
        setAt: now(),
        ...(input.url ? { url: input.url } : {}),
        ...(input.note ? { note: input.note } : {}),
      };
      entries.set(provider, { reset, last: entries.get(provider)?.last ?? null });
      save();
      scheduleExpiry();
      notify(provider);
      return reset;
    },

    /** Removes the provider's announcement; false if it had none. */
    clear(provider: ProviderId): boolean {
      if (!entries.delete(provider)) return false;
      save();
      scheduleExpiry();
      notify(provider);
      return true;
    },

    get,

    list(): Partial<Record<ProviderId, AnnouncedReset>> {
      expire();
      const out: Partial<Record<ProviderId, AnnouncedReset>> = {};
      for (const [provider, entry] of entries) out[provider] = entry.reset;
      return out;
    },

    /**
     * A usage reading for `provider`: clears its announcement when the reset
     * has landed since the last reading.
     */
    observe,

    /**
     * `usage` with the provider's announcement on it (observing the reading
     * first). Without one here, `remote` (a /proxy remote's, passed on) is
     * used; any other announcement already on `usage` is dropped.
     */
    decorate(provider: ProviderId, usage: UsageData | null, remote?: AnnouncedReset | null): UsageData | null {
      if (!usage) return usage;
      observe(provider, usage);
      const reset = get(provider) ?? remote ?? null;
      if (reset === (usage.announcedReset ?? null)) return usage;
      if (!reset) {
        const { announcedReset: _dropped, ...rest } = usage;
        return rest;
      }
      return { ...usage, announcedReset: reset };
    },

    dispose(): void {
      if (expiryTimer) clearTimeout(expiryTimer);
      expiryTimer = null;
    },
  };
}

export type AnnouncedResetStore = ReturnType<typeof createAnnouncedResetStore>;

let defaultStore: AnnouncedResetStore | null = null;
let changeListener: ((provider: ProviderId) => void) | null = null;

/** The daemon's store, created on first use. */
export function announcedResets(): AnnouncedResetStore {
  defaultStore ??= createAnnouncedResetStore({ onChange: provider => changeListener?.(provider) });
  return defaultStore;
}

/** Re-broadcast a provider's usage whenever its announcement changes. */
export function setAnnouncedResetChangeListener(listener: ((provider: ProviderId) => void) | null): void {
  changeListener = listener;
}
