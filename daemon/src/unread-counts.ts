/** Unread counts as stored: nonnegative integers by conversation id; anything else is dropped. */
export function parseUnreadCounts(value: string | null | undefined): Record<string, number> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const counts: Record<string, number> = {};
    for (const [id, count] of Object.entries(parsed)) if (Number.isSafeInteger(count) && (count as number) >= 0) counts[id] = count as number;
    return counts;
  } catch {
    return {};
  }
}
