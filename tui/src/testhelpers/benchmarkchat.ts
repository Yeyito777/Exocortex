import type { TerminalScreen } from "./terminalscreen";

/** The perfbench layout has a 28-column sidebar and two header rows. */
export const showsBenchmarkChat = (name: string) => (screen: TerminalScreen) => {
  const rows = screen.plainRows();
  if (!rows[0]!.slice(33).includes(name)) return false;
  // Cold switches paint the new title immediately. The same frame has a
  // braille spinner in the first history row, sometimes beside a task card.
  return !/^\s*[\u2800-\u28ff] Loading\.\.\.(?:\s|$)/.test(rows[2]!.slice(28));
};

interface OpenTrace {
  at: number;
  name: string;
  data: { convId?: string; reqId?: string; copy?: string; elapsedMs?: number };
}

/** Match PTY samples in press order. The two-ms tolerance for wall clock
 * timestamps can put the same request in two windows. Consume it once. */
export function benchmarkOpenMatcher<T extends OpenTrace>(events: readonly T[]) {
  const copies = new Map<string, string>();
  let keyed = false;
  let latest: OpenTrace["data"] | undefined;
  for (const { name, data } of events) {
    if (name === "tui_request") latest = data;
    if (name !== "conversation_switch" || !data.copy) continue;
    // Older TUIs tracked only their latest switch without logging its
    // request id. Use that request when the conversation agrees.
    if (data.reqId) keyed = true;
    const reqId = data.reqId ?? (latest && latest.convId === data.convId ? latest.reqId : undefined);
    if (reqId) copies.set(reqId, data.copy);
    latest = undefined;
  }
  // Skip superseded clicks when every paint is keyed. Older builds omit
  // some local paints entirely, so keep the timing estimate for those.
  const requests = events.filter(e => e.name === "tui_request" && e.data.reqId && (!keyed || copies.has(e.data.reqId)));
  let next = 0;
  return ({ id, pressed, painted }: { id: string; pressed: number; painted: number }) => {
    const index = requests.findIndex((e, i) => i >= next && e.data.convId === id && e.at >= pressed - 2 && e.at <= painted + 2);
    if (index < 0) return null;
    next = index + 1;
    const request = requests[index]!;
    const reqId = request.data.reqId!;
    const of = (name: string) => events.find(e => e.name === name && e.data.reqId === reqId);
    const answered = of("daemon_complete"), received = of("tui_received"), applied = of("tui_applied");
    if (!answered || !received || received.data.elapsedMs === undefined) return null;
    const got = request.at + received.data.elapsedMs;
    const copy = copies.get(reqId);
    const fromCopy = copy === undefined ? painted < got : copy === "current" || copy === "stale" || copy === "prefetched";
    return { request, answered, applied, got, fromCopy };
  };
}
