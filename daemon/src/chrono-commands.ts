/**
 * `/chrono`: Chrono schedules the user manages directly. They are ordinary
 * conversation-owned schedules, so the model sees and may manage them too.
 */

import { chronoShortId } from "@exocortex/shared/chrono";
import type { ChronoCommand, ChronoRepeat, ChronoResultEvent, ChronoScheduleSummary } from "@exocortex/shared/protocol";
import {
  cancelOwnedChronoSchedules,
  createChronoSchedule,
  listChronoSchedules,
  queuedChronoWakeScheduleIds,
  type ChronoSchedule,
  savedSchedule,
} from "./chrono-service";

function summarize(schedule: ChronoSchedule): ChronoScheduleSummary {
  return {
    id: schedule.id,
    title: schedule.title,
    nextAt: schedule.nextAt,
    kind: schedule.target.kind === "conversation" ? "message" : "command",
    payload: schedule.target.kind === "conversation" ? schedule.target.message : schedule.target.command,
    ...(schedule.recurrence ? { recurrence: schedule.recurrence } : {}),
    status: schedule.status ?? "scheduled",
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Wire repeats are untrusted; the scheduler validates values but expects these shapes. */
function wireRepeat(value: unknown): { repeat?: ChronoRepeat; error?: string } {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Invalid Chrono repeat." };
  const repeat = value as Record<string, unknown>;
  if (typeof repeat.unit !== "string"
      || (repeat.interval !== undefined && typeof repeat.interval !== "number")
      || (repeat.weekdays !== undefined && (!Array.isArray(repeat.weekdays) || repeat.weekdays.some(day => typeof day !== "string")))) {
    return { error: "Invalid Chrono repeat." };
  }
  return { repeat: value as ChronoRepeat };
}

/** An exact id, `all`, or a unique prefix of a short id (with or without `chrono:`). */
function matchScheduleIds(query: string, ids: string[]): { ids?: string[]; error?: string } {
  const typed = query.trim();
  if (!typed) return { error: "Usage: /chrono cancel <id|all>" };
  if (typed === "all") {
    return ids.length ? { ids } : { error: "No Chrono schedules to cancel." };
  }
  if (ids.includes(typed)) return { ids: [typed] };
  const prefix = typed.replace(/^chrono:/, "").toLowerCase();
  const matches = ids.filter(id => id.replace(/^chrono:/, "").toLowerCase().startsWith(prefix));
  if (matches.length === 1) return { ids: matches };
  if (matches.length === 0) return { error: `No Chrono schedule in this conversation matches ${typed}.` };
  return { error: `${typed} matches ${matches.length} schedules (${matches.map(id => chronoShortId(id)).join(", ")}); type more of the id.` };
}

export async function runChronoCommand(cmd: ChronoCommand): Promise<{ event?: ChronoResultEvent; error?: string }> {
  const result = (extra: Partial<ChronoResultEvent> = {}): { event: ChronoResultEvent } => ({
    event: {
      type: "chrono_result",
      reqId: cmd.reqId,
      convId: cmd.convId,
      action: cmd.action,
      schedules: listChronoSchedules(cmd.convId).map(summarize),
      ...extra,
    },
  });

  if (cmd.action === "list") return result();

  if (cmd.action === "create") {
    const { repeat, error } = wireRepeat(cmd.repeat);
    if (error) return { error };
    const created = await savedSchedule(createChronoSchedule({
      ownerConversationId: cmd.convId,
      at: optionalString(cmd.at),
      repeat,
      timezone: optionalString(cmd.timezone),
      message: optionalString(cmd.message),
      command: optionalString(cmd.command),
    }));
    if (!created.schedule) return { error: created.error ?? "Could not create Chrono schedule." };
    return result({ created: summarize(created.schedule) });
  }

  if (cmd.action === "cancel") {
    const cancellable = new Set([
      ...listChronoSchedules(cmd.convId).map(schedule => schedule.id),
      ...queuedChronoWakeScheduleIds(cmd.convId),
    ]);
    const matched = matchScheduleIds(optionalString(cmd.scheduleId) ?? "", [...cancellable]);
    if (!matched.ids) return { error: matched.error };
    const outcomes = await cancelOwnedChronoSchedules(matched.ids, cmd.convId);
    const cancelled = outcomes.flatMap(outcome => outcome.cancelled ?? []);
    const warning = outcomes.flatMap(outcome => outcome.warning ?? outcome.error ?? []).join("\n");
    if (!cancelled.length) return { error: warning };
    return result({ cancelled, ...(warning ? { warning } : {}) });
  }

  return { error: "Invalid Chrono action. Use list, create, or cancel." };
}
