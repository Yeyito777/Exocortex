/**
 * Limit a burst of main-thread work to small FIFO batches, with a turn
 * for other clients between them. Each caller gets its own budget.
 * No await when the next slot is available now.
 */
export function batchPerTick(limit: number): () => Promise<void> | undefined {
  let available = limit;
  const waiting: Array<() => void> = [];
  function nextBatch(): void {
    const batch = waiting.splice(0, limit);
    available = limit - batch.length;
    if (batch.length) setImmediate(nextBatch);
    for (const resume of batch) resume();
  }
  return () => {
    if (!available) return new Promise<void>(resolve => waiting.push(resolve));
    if (available === limit) setImmediate(nextBatch);
    available--;
  };
}
