/**
 * Where a card drawn over the screen goes: centred, never above row 1 or left
 * of column 1. The Accounts screen, /instructions and the resources breakdown
 * share it, so they all open in the same place.
 */
export function centeredCard(totalRows: number, totalCols: number, width: number, height: number): { top: number; left: number } {
  return {
    top: Math.max(1, Math.floor((totalRows - height) / 2) + 1),
    left: Math.max(1, Math.floor((totalCols - width) / 2) + 1),
  };
}
