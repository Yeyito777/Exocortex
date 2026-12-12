/** Text for `/account claude`: each account's sign-in, limits and usage, then the combined bars' numbers. */

import { homedir } from "os";
import type { UsageData, UsageWindow } from "../../messages";
import { CLAUDE_TOKEN_WARNING_MS, claudeLoginCommand, claudeTokenExpiresAt, MAIN_ACCOUNT_ID } from "./accounts";
import type { ClaudeRoutingMode } from "@exocortex/shared/protocol";
import type { ClaudeAccountReport } from "./account-pool";
import { describeRoutingMode, formatEndTime, routingModeName } from "./routing-settings";
import { isSubscriptionAuth } from "./cli";

function displayPath(path: string): string {
  const home = homedir();
  return path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

export function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${mins < 10 ? "0" : ""}${mins}m`;
  return `${mins}m`;
}

function formatWindow(label: string, window: UsageWindow | null | undefined, now: number): string {
  if (!window) return `${label} ?`;
  if (window.resetsAt !== null && window.resetsAt <= now) return `${label} 0%`;
  const reset = window.resetsAt !== null ? ` (resets in ${formatDuration(window.resetsAt - now)})` : "";
  return `${label} ${Math.round(window.utilization)}%${reset}`;
}

function formatState(report: ClaudeAccountReport, now: number): string {
  if (report.subscriptionEndsAt != null && report.subscriptionEndsAt <= now) return `subscription ended ${formatEndTime(report.subscriptionEndsAt)}: no new turns`;
  if (report.block) return `blocked: ${report.block.reason} (checked again in ${formatDuration(report.block.until - now)})`;
  if (!report.status) return "not checked";
  if (!report.status.loggedIn) return "signed out";
  if (!isSubscriptionAuth(report.status)) return `signed in with ${report.status.authMethod ?? "an unknown method"}, not a Claude subscription`;
  if (report.limited) {
    return report.limitedUntil !== null ? `at a usage limit (for ${formatDuration(report.limitedUntil - now)})` : "at a usage limit";
  }
  return report.paused ? "ready, paused (no new work)" : "ready";
}

/** Its subscription's end while it is still ahead: what routing does about it. */
function formatSubscriptionEnd(report: ClaudeAccountReport, now: number): string | null {
  const end = report.subscriptionEndsAt;
  if (end == null || end <= now) return null;
  return `subscription ends ${formatEndTime(end)} (in ${formatDuration(end - now)}): its weekly usage is paced to run out by then`;
}

/** The account's long-lived token: when its year ends, a reminder once that is near, and why it is not in use. */
function formatToken(report: ClaudeAccountReport, now: number): string | null {
  const token = report.account.token;
  if (!token) return null;
  const end = claudeTokenExpiresAt(token);
  const date = new Date(end).toISOString().slice(0, 10);
  const mint = `mint a new one with \`claude setup-token\`, then scripts/claude-account-token ${report.account.id}`;
  if (report.status?.tokenProblem) return `long-lived token not in use (${report.status.tokenProblem}): ${mint}`;
  if (end <= now) return `long-lived token past its year (${date}): ${mint}`;
  if (end - now <= CLAUDE_TOKEN_WARNING_MS) return `long-lived token ends in ${formatDuration(end - now)} (${date}): ${mint}`;
  return `long-lived token until ${date}`;
}

function formatAccount(report: ClaudeAccountReport, now: number): string[] {
  const { account, status } = report;
  const who = [status?.email, status?.subscriptionType].filter(Boolean).join(" · ");
  const lines = [`  ${account.id}${who ? ` — ${who}` : ""} — ${formatState(report, now)}`];
  lines.push(`      ${account.id === MAIN_ACCOUNT_ID ? "Claude Code's own login" : "config"}: ${displayPath(account.configDir)}`);
  const token = formatToken(report, now);
  if (token) lines.push(`      ${token}`);
  const end = formatSubscriptionEnd(report, now);
  if (end) lines.push(`      ${end}`);
  if (report.available) {
    const activity = [
      report.activeTurns > 0 ? `${report.activeTurns} turn${report.activeTurns === 1 ? "" : "s"} running` : null,
      report.conversations > 0 ? `${report.conversations} conversation${report.conversations === 1 ? "" : "s"} with a warm cache` : null,
    ].filter(Boolean).join(", ");
    const fiveHour = report.usage?.noFiveHourLimit ? "5-hour n/a" : formatWindow("5-hour", report.usage?.fiveHour, now);
    // The Fable allowance, where the account reports one; a refused Fable request says so, since the bar may not.
    const fable = report.usage?.fable;
    const held = fable?.limitedUntil != null && fable.limitedUntil > now ? `, Fable refused for ${formatDuration(fable.limitedUntil - now)}` : "";
    const fablePart = fable ? ` · ${formatWindow("Fable", fable, now)}${held}` : "";
    lines.push(`      ${fiveHour} · ${formatWindow("weekly", report.usage?.sevenDay, now)}${fablePart}${activity ? ` · ${activity}` : ""}`);
  } else if (!report.block && (!status || !status.loggedIn || !isSubscriptionAuth(status))) {
    lines.push(`      sign in from a terminal: ${claudeLoginCommand(account)}`);
  }
  return lines;
}

function formatCombined(usage: UsageData | null): string | null {
  if (!usage?.capacity) return null;
  const part = (label: string, window: UsageWindow | null, capacity: number) =>
    capacity > 0 ? `${label} ${window ? Math.round(window.utilization) : "?"}/${capacity}%` : `${label} n/a`;
  const fable = usage.fable ? ` · ${part("Fable", usage.fable, usage.fableCapacity ?? usage.capacity)}` : "";
  return `Combined (the usage bars): ${part("5-hour", usage.fiveHour, usage.fiveHourCapacity ?? usage.capacity)} · ${part("weekly", usage.sevenDay, usage.capacity)}${fable}`;
}

export function formatClaudeAccountReports(
  reports: ClaudeAccountReport[],
  combined: UsageData | null,
  now = Date.now(),
  mode: ClaudeRoutingMode = { kind: "pace" },
): string {
  const lines = ["Claude accounts:"];
  for (const report of reports) lines.push(...formatAccount(report, now));
  const total = formatCombined(combined);
  if (total) lines.push("", total);
  lines.push(
    "",
    reports.length > 1
      ? `Routing: ${routingModeName(mode)}: ${describeRoutingMode(mode)}. A conversation stays on its account while its prompt cache is warm.`
      : "Add another Claude account with /account claude add <name>.",
  );
  return lines.join("\n");
}
