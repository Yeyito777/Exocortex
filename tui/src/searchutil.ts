/**
 * Shared search helpers.
 *
 * Small, generic utilities for case-insensitive substring search used by both
 * chat-history search and sidebar conversation search.
 */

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

export function countCaseInsensitiveMatches(text: string, query: string): number {
  let count = 0;
  eachMatch(text, query, () => count++);
  return count;
}

export function findCaseInsensitiveMatches(text: string, query: string): { from: number; to: number }[] {
  const matches: { from: number; to: number }[] = [];
  eachMatch(text, query, (from, to) => matches.push({ from, to }));
  return matches;
}
