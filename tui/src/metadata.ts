/**
 * Message metadata renderer.
 *
 * Takes MessageMetadata and produces display lines.
 * This is the only file that knows how to render metadata.
 */

import { formatModelDisplayName, type MessageMetadata } from "./messages";
import { theme } from "./theme";
import { truncateToWidth, visibleLength } from "./textwidth";
import type { ClockFormat } from "./clock";
import { generationTokensPerSecond } from "@exocortex/shared/generation-throughput";

// ── Formatting ──────────────────────────────────────────────────────

export function formatDuration(ms: number): string {
  if (ms < 1000) return "0s";
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s`;
  const minutes = totalMinutes % 60;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h ${minutes}m ${seconds}s`;
  const hours = totalHours % 24;
  const totalDays = Math.floor(totalHours / 24);
  if (totalDays < 7) return `${totalDays}d ${hours}h ${minutes}m ${seconds}s`;
  const days = totalDays % 7;
  const weeks = Math.floor(totalDays / 7);

  return `${weeks}w ${days}d ${hours}h ${minutes}m ${seconds}s`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

interface ClockParts { year: number; month: number; day: number; hour: number; minute: number }

const clockFormatters = new Map<string, Intl.DateTimeFormat>();

/** Wall-clock fields of an instant in `timeZone` (default: this machine's zone). */
function clockParts(ms: number, timeZone?: string): ClockParts {
  if (timeZone === undefined) {
    // Asked for several times per message and frame: about a tenth of what Intl takes.
    const at = new Date(ms);
    return { year: at.getFullYear(), month: at.getMonth() + 1, day: at.getDate(), hour: at.getHours(), minute: at.getMinutes() };
  }
  const key = timeZone ?? "";
  let formatter = clockFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    clockFormatters.set(key, formatter);
  }
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(ms)) if (part.type !== "literal") parts[part.type] = Number(part.value);
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour % 24, minute: parts.minute };
}

/** Sortable local calendar day of `ms`, changing with the "today"/"yesterday" labels. */
export function localDayKey(ms: number, timeZone?: string): string {
  const { year, month, day } = clockParts(ms, timeZone);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Milliseconds from `now` until the next local midnight (DST-safe: re-derived from wall-clock fields). */
export function msUntilLocalMidnight(now: number, timeZone?: string): number {
  const { hour, minute } = clockParts(now, timeZone);
  const sinceMidnight = (hour * 60 + minute) * 60_000 + (now % 60_000 + 60_000) % 60_000;
  return Math.max(1_000, Math.min(26 * 3_600_000, 24 * 3_600_000 - sinceMidnight));
}

/**
 * When the AI finished, in the viewer's zone. 12h (default): `2:03pm` today,
 * `yesterday 10:41pm`, `Oct 19 9:12am`, `Oct 19 2025 9:12am` in another year.
 * 24h: `14:03`, `yesterday 22:41`, `Oct 19 09:12`, `Oct 19 2025 09:12`.
 * Returns null for a missing/invalid timestamp.
 */
export function formatFinishTime(
  endedAt: number | null | undefined,
  now: number,
  timeZone?: string,
  clock: ClockFormat = "12h",
): string | null {
  if (typeof endedAt !== "number" || !Number.isFinite(endedAt)) return null;
  const then = clockParts(endedAt, timeZone);
  const current = clockParts(now, timeZone);
  const time = formatClockTime(endedAt, timeZone, clock);
  const dayDiff = Math.round((Date.UTC(current.year, current.month - 1, current.day)
    - Date.UTC(then.year, then.month - 1, then.day)) / 86_400_000);
  if (dayDiff === 0) return time;
  if (dayDiff === 1) return `yesterday ${time}`;
  const year = then.year === current.year ? "" : ` ${then.year}`;
  return `${MONTHS[then.month - 1]} ${then.day}${year} ${time}`;
}

/** The clock alone (`2:03pm`, `14:03`): the chat view's day rows carry the day. */
export function formatClockTime(at: number, timeZone?: string, clock: ClockFormat = "12h"): string {
  const then = clockParts(at, timeZone);
  const minute = String(then.minute).padStart(2, "0");
  return clock === "24h"
    ? `${String(then.hour).padStart(2, "0")}:${minute}`
    : `${then.hour % 12 || 12}:${minute}${then.hour < 12 ? "am" : "pm"}`;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const FULL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Whole local days from `at`'s day to `now`'s (0 today, 1 yesterday). */
function localDayDiff(at: number, now: number, timeZone?: string): { then: ClockParts; current: ClockParts; days: number; thenDay: number } {
  const then = clockParts(at, timeZone);
  const current = clockParts(now, timeZone);
  const thenDay = Date.UTC(then.year, then.month - 1, then.day);
  return { then, current, thenDay, days: Math.round((Date.UTC(current.year, current.month - 1, current.day) - thenDay) / 86_400_000) };
}

/** The chat view's day divider label, as Discord's: always the full date, `December 10, 2026`. */
export function formatDividerDate(at: number, timeZone?: string): string {
  const then = clockParts(at, timeZone);
  return `${FULL_MONTHS[then.month - 1]} ${then.day}, ${then.year}`;
}

/**
 * When a chat message was sent or finished, as Discord's message header: the
 * clock today (`9:14am`), `Yesterday 3:03pm`, the weekday within the last week
 * (`Tuesday 2:10pm`), then `Dec 8 2:10pm`, `Dec 8 2025 2:10pm` in another year.
 * 24h: `Yesterday 15:03`.
 */
export function formatChatTime(at: number, now: number, timeZone?: string, clock: ClockFormat = "12h"): string {
  const time = formatClockTime(at, timeZone, clock);
  const { then, current, days, thenDay } = localDayDiff(at, now, timeZone);
  if (days <= 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  if (days < 7) return `${WEEKDAYS[new Date(thenDay).getUTCDay()]} ${time}`;
  return `${MONTHS[then.month - 1]} ${then.day}${then.year === current.year ? "" : ` ${then.year}`} ${time}`;
}

// One formatter for every call: Number#toLocaleString builds a new one each
// time (~65 µs on the Mac), and live token counts are formatted every frame.
const tokenCountFormat = new Intl.NumberFormat("en-US");

function formatTokenCount(tokens: number): string {
  if (Number.isInteger(tokens) && tokens > -1000 && tokens < 1000) return `${tokens}`;
  return tokenCountFormat.format(tokens);
}

// ── Renderer ────────────────────────────────────────────────────────

/**
 * Render message metadata into display lines.
 *
 * Format: model | N tokens/s | duration [| finish time] [| N tokens with diagnostics enabled]
 *
 * Working: the live duration (`1m 12s`). Final: the duration stays and the
 * finish time follows it (`1m 12s | 2:03pm`), taken from metadata.endedAt (the
 * instant the duration stopped) in the TUI machine's local zone, so it is
 * right over /ssh. Messages with no endedAt show only the duration.
 *
 * Throughput is an exponentially weighted average of this message's last ten
 * API rounds, supplied by the daemon. Each sample is output tokens / request
 * seconds (TTFT + generation). A new message starts at zero.
 * Tool time, message duration, and the work timer never enter this calculation.
 *
 * @param metadata  The metadata to render (null = no output).
 * @param options.active  Keep elapsed time live even if endedAt is persisted.
 * @param options.width  Available pane columns, including the assistant indent.
 * @param options.diagnostics  Also display the accumulated output-token count.
 * @param options.showDuration  Leave out the finish time (tests and tooling; not user-facing).
 * @param options.clock  12h (default) or 24h finish time.
 * @param options.timeZone  IANA zone for the finish time (default: this machine's).
 * @returns Lines to append below the message content.
 */
export function renderMetadata(
  metadata: MessageMetadata | null,
  options: { active?: boolean; now?: number; width?: number; diagnostics?: boolean; timeZone?: string; clock?: ClockFormat; showDuration?: boolean } = {},
): string[] {
  if (!metadata) return [];

  const parts: string[] = [];

  // Model (what paid for the turn shows in the usage block, not here)
  parts.push(formatModelDisplayName(metadata.model));

  const now = options.now ?? Date.now();
  const end = options.active ? now : metadata.endedAt ?? now;

  // Never estimate generation throughput from the message's elapsed time.
  const throughput = metadata.generationThroughput;
  const measuredRate = generationTokensPerSecond(throughput?.model === metadata.model ? throughput : undefined);
  // Optimistic messages exist before streaming_started supplies the fresh
  // daemon history. Show zero, never a prior message's rate, while waiting.
  const rate = measuredRate ?? (metadata.endedAt === null ? 0 : null);
  parts.push(`${rate === null ? "—" : rate.toFixed(1)} tokens/s`);

  // The duration counts from the start of the run (its work timer). While
  // working (no endedAt, or kept live via options.active) it is the live timer;
  // once final it stops and the finish clock follows it. Messages without
  // endedAt (legacy history, live turns) show only the duration.
  parts.push(formatDuration(end - (metadata.workTimerStartedAt ?? metadata.startedAt)));
  const finished = options.active || options.showDuration ? null : formatFinishTime(metadata.endedAt, now, options.timeZone, options.clock);
  if (finished) parts.push(finished);

  if (options.diagnostics) parts.push(`${formatTokenCount(metadata.tokens)} tokens`);

  // Metadata is single-line chrome, not a wrapped content block. Include the
  // indent in its column budget so it cannot paint into a neighboring pane.
  const line = truncateToWidth(`  ${parts.join(" | ")}`, options.width ?? Infinity);
  return [`${theme.dim}${line}${theme.reset}`];
}

/** A model's name in the chat view, as the messages view writes it: `Opus-5.5`, `GPT-6-Astra`. */
export function chatModelName(model: string): string {
  return formatModelDisplayName(model);
}

/**
 * The chat view's one dim row under a message to the owner (docs/owner-chat.md):
 * `Opus-5.5 | 6m 34s | 8:17am`, its time as Discord's header names it (`Yesterday 3:03pm`, formatChatTime). A reply's time working is its turn's
 * duration and the clock its finish; a sent message (`sent`) reads
 * `Opus-5.5 | 2m 5s | 8:29am | phone` (every agent message in Chat is a send,
 * so no `↗` marks it), its time working from its turn's start
 * (`workStartedAt`, left out when unknown) to the send.
 */
export function renderChatMetadata(
  metadata: MessageMetadata | null,
  options: {
    now?: number;
    width?: number;
    timeZone?: string;
    clock?: ClockFormat;
    /** A live turn (a durable sleep): the duration runs and no finish time shows. */
    active?: boolean;
    sent?: { route?: string; pushFailed?: boolean; workStartedAt?: number | null; to?: string };
  } = {},
): string[] {
  if (!metadata) return [];
  const now = options.now ?? Date.now();
  let duration: string | null = null;
  const rest: string[] = [];
  if (options.sent) {
    const sentAt = metadata.startedAt;
    const from = options.sent.workStartedAt;
    if (from != null && from <= sentAt) duration = formatDuration(sentAt - from);
    if (Number.isFinite(sentAt)) rest.push(formatChatTime(sentAt, now, options.timeZone, options.clock));
    if (options.sent.route === "phone") rest.push("phone");
    else if (options.sent.pushFailed) rest.push("phone failed");
    // An agent chat's exo message: where it went.
    if (options.sent.to) rest.push(`→ ${options.sent.to}`);
  } else {
    const end = options.active ? now : metadata.endedAt ?? now;
    // The turn's own time, not the run's work timer (which carries on across chained turns).
    duration = formatDuration(end - metadata.startedAt);
    if (!options.active && typeof metadata.endedAt === "number" && Number.isFinite(metadata.endedAt)) {
      rest.push(formatChatTime(metadata.endedAt, now, options.timeZone, options.clock));
    }
  }
  // Short of room the model goes first, then the time working: the clock stays.
  const lead = "  ";
  const width = options.width ?? Infinity;
  const withDuration = duration ? [duration, ...rest] : rest;
  const choices = [[chatModelName(metadata.model), ...withDuration], withDuration, rest].filter(parts => parts.length > 0);
  const fits = choices.find(parts => visibleLength(lead + parts.join(" | ")) <= width) ?? choices.at(-1) ?? [];
  const line = truncateToWidth(lead + fits.join(" | "), width);
  return [`${theme.dim}${line}${theme.reset}`];
}
