/**
 * Shared search helpers.
 *
 * Small, generic utilities for case-insensitive substring search used by both
 * chat-history search and sidebar conversation search.
 */

export type MatchDirection = "forward" | "backward";

/** Unicode default lowercasing expands İ to i + combining dot. Map increasing
 * match positions back to the source without a table the size of the history.
 * Starts and ends need separate cursors because matches can overlap. */
function originalOffset(text: string): (index: number) => number {
  let next = text.indexOf("İ");
  let extra = 0;
  return index => {
    while (next !== -1 && next + extra < index) {
      extra++;
      next = text.indexOf("İ", next + 1);
    }
    return index - extra;
  };
}

function eachMatch(text: string, query: string, visit: (from: number, to: number) => void): void {
  if (!query) return;
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const expanded = lowerText.length !== text.length;
  const startOffset = expanded ? originalOffset(text) : null;
  const endOffset = expanded ? originalOffset(text) : null;
  let pos = 0;
  while (pos <= lowerText.length - lowerQuery.length) {
    const idx = lowerText.indexOf(lowerQuery, pos);
    if (idx === -1) break;
    const end = idx + lowerQuery.length;
    if (startOffset && endOffset) visit(startOffset(idx), endOffset(end - 1) + 1);
    else visit(idx, end);
    pos = idx + 1; // allow overlapping matches
  }
}

export function findAllCaseInsensitiveMatchStarts(text: string, query: string): number[] {
  const matches: number[] = [];
  eachMatch(text, query, from => matches.push(from));
  return matches;
}

export function findCaseInsensitiveMatches(text: string, query: string): { from: number; to: number }[] {
  const matches: { from: number; to: number }[] = [];
  eachMatch(text, query, (from, to) => matches.push({ from, to }));
  return matches;
}

export function findNextSortedMatch(
  matches: number[],
  fromPos: number,
  direction: MatchDirection,
): number | null {
  if (matches.length === 0) return null;

  if (direction === "forward") {
    for (const matchPos of matches) {
      if (matchPos > fromPos) return matchPos;
    }
    return matches[0];
  }

  for (let i = matches.length - 1; i >= 0; i--) {
    if (matches[i] < fromPos) return matches[i];
  }
  return matches[matches.length - 1];
}
