import type { TerminalScreen } from "./terminalscreen";

/** The perfbench layout has a 28-column sidebar and two header rows. */
export const showsBenchmarkChat = (name: string) => (screen: TerminalScreen) => {
  const rows = screen.plainRows();
  if (!rows[0]!.slice(33).includes(name)) return false;
  // Cold switches paint the new title immediately. The same frame has a
  // braille spinner in the first history row, sometimes beside a task card.
  return !/^\s*[\u2800-\u28ff] Loading\.\.\.(?:\s|$)/.test(rows[2]!.slice(28));
};
