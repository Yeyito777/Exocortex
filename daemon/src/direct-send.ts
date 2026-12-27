/**
 * Exactly-once direct sends (send_message with acceptAck).
 *
 * A prompt the TUI wrote can be lost with its connection: a daemon restart or a
 * dropped /ssh link between the write and the daemon's answer. The TUI keeps
 * each unanswered prompt and replays its identity on reconnect. Older clients
 * supply only the start time. Here a repeat is answered, never run twice:
 * - its prompt is in the transcript already: ack;
 * - the first copy is still being admitted: the repeat gets that copy's verdict;
 * - otherwise it is a new send.
 * An admitted send is acked once its user message is committed.
 */

import { getDaemonShutdownMode } from "./daemon-lifecycle";
import type { AssistantTurnOutcome } from "./orchestrator";
import type { ConnectedClient, DaemonServer } from "./server";

/** A fresh ID created after this daemon's pong cannot be in an earlier daemon's transcript. */
export const deliveryEpoch = crypto.randomUUID();

interface DirectSend {
  reqId?: string;
  convId: string;
  startedAt: number;
  directSendId?: string;
}

/** null: admitted; otherwise the refusal. */
type Admission = Promise<string | null>;

/** Sends being admitted or run, by conversation, clock and optional client id. */
const admissions = new Map<string, Admission>();

function admissionKey(send: DirectSend): string {
  return `${send.convId}\n${send.startedAt}\n${send.directSendId ?? ""}`;
}

/** Direct sends this daemon committed or recognized in an older transcript. */
const stored = new Set<string>();

/** For every direct send, once its prompt is in the transcript. */
export function noteDirectSendStored(convId: string, startedAt: number, directSendId?: string): void {
  stored.add(admissionKey({ convId, startedAt, directSendId }));
}

/** True after commit, false while a copy is being admitted, unknown for an older receipt. */
export function directSendStored(convId: string, startedAt: number, directSendId?: string): boolean | undefined {
  const key = admissionKey({ convId, startedAt, directSendId });
  return stored.has(key) ? true : admissions.has(key) ? false : undefined;
}

function ack(server: DaemonServer, client: ConnectedClient, send: DirectSend): void {
  server.sendTo(client, { type: "ack", reqId: send.reqId, convId: send.convId });
}

/**
 * Run `send` once. `run` starts its turn and must call `onCommitted` once the
 * user message is in the transcript. `alreadyStored`: the prompt was there when
 * the send came. Returns the turn's outcome, or null for a repeat that was
 * answered here.
 */
export async function runDirectSendOnce(
  server: DaemonServer,
  client: ConnectedClient,
  send: DirectSend,
  alreadyStored: boolean,
  run: (onCommitted: () => void) => Promise<AssistantTurnOutcome>,
): Promise<AssistantTurnOutcome | null> {
  const key = admissionKey(send);
  const earlier = admissions.get(key);
  if (earlier) {
    const refusal = await earlier;
    // The cache can already show the prompt while the writer can still refuse it.
    if (refusal === null) ack(server, client, send);
    else {
      server.sendTo(client, {
        type: "error", reqId: send.reqId, convId: send.convId, message: refusal,
        ...(getDaemonShutdownMode() ? { reason: "daemon_shutting_down" as const } : {}),
      });
    }
    return null;
  }
  // The ack can be lost again, and a trim can remove the matching history row.
  if (alreadyStored) stored.add(key);
  if (stored.has(key)) {
    ack(server, client, send);
    return null;
  }
  let settle!: (refusal: string | null) => void;
  admissions.set(key, new Promise<string | null>(resolve => { settle = resolve; }));
  try {
    const outcome = await run(() => {
      settle(null);
      ack(server, client, send);
    });
    settle(outcome.error ?? "The prompt was not sent.");
    return outcome;
  } catch (error) {
    settle(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    admissions.delete(key);
  }
}
