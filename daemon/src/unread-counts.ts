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

/** In order of marking, with only the counts that differ from one. */
export interface UnreadState { ids: string[]; counts: Record<string, number> }
/** Null clears the mark. Zero is an unread inbox notice. */
export interface UnreadChange { id: string; count: number | null; previousCount: number | null }
