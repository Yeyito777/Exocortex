import type { Command, Event } from "../protocol";

export type ReplayableBtwCommand = Extract<Command, { type: "btw_query" | "btw_followup" | "btw_close" }>;
export interface SequencedBtwCommand {
  command: ReplayableBtwCommand;
  sequence: number;
}

export function isBtwMutation(command: Command): command is ReplayableBtwCommand {
  return command.type === "btw_query" || command.type === "btw_followup" || command.type === "btw_close";
}

/** Tracks ambiguous BTW socket writes until the daemon confirms durable state. */
export class BtwMutationReplay {
  private readonly unresolved = new Map<string, SequencedBtwCommand>();

  get size(): number {
    return this.unresolved.size;
  }

  pendingQuestion(convId: string): { sessionId: string; turnId: string } | undefined {
    const cmd = this.unresolved.get(convId)?.command;
    if (!cmd || cmd.type === "btw_close") return;
    return { sessionId: cmd.sessionId, turnId: cmd.type === "btw_followup" ? cmd.turnId : cmd.sessionId };
  }

  record(command: ReplayableBtwCommand, sequence: number): void {
    // The TUI serializes BTW questions (a new follow-up is accepted only after the
    // prior turn settles), so at most one question mutation per conversation can
    // be ambiguous. A later close intentionally supersedes that pending mutation.
    this.unresolved.set(command.convId, { command, sequence });
  }

  /** Forget everything, e.g. when the endpoint these mutations targeted is left. */
  clear(): void {
    this.unresolved.clear();
  }

  values(): IterableIterator<SequencedBtwCommand> {
    return this.unresolved.values();
  }

  settle(event: Event): Exclude<ReplayableBtwCommand, { type: "btw_close" }> | "retry" | undefined {
    if (event.type === "error" && event.reqId) {
      // The daemon answered this exact mutation with a failure. Replaying it on
      // every reconnect would repeat the failure (and a BTW query's LLM call).
      // Persistence failures are reported without a reqId and stay replayable.
      for (const [convId, pending] of this.unresolved) {
        if (pending.command.reqId !== event.reqId || (event.convId && event.convId !== convId)) continue;
        if (event.reason === "daemon_shutting_down") return "retry";
        this.unresolved.delete(convId);
        return pending.command.type === "btw_close" ? undefined : pending.command;
      }
      return;
    }
    if (!("convId" in event) || typeof event.convId !== "string") return;
    const pending = this.unresolved.get(event.convId);
    if (!pending) return;

    const { command } = pending;
    const mutation = command.type === "btw_query"
      ? "start"
      : command.type === "btw_followup" ? "followup" : "close";
    if (event.type === "btw_mutation_settled") {
      if (event.mutation !== mutation || (event.reqId && event.reqId !== command.reqId)
          || (command.sessionId && event.sessionId !== command.sessionId)
          || (command.type === "btw_followup" && event.turnId !== command.turnId)) return;
      this.unresolved.delete(event.convId);
      return event.refusal && command.type !== "btw_close" ? command : undefined;
    }

    // Terminal/session events are compatible acknowledgements for accepted starts
    // and closes. Snapshots alone are deliberately not: persistence failures send
    // an authoritative rollback snapshot while the mutation must remain replayable.
    if (command.type === "btw_query") {
      if ("sessionId" in event && event.sessionId === command.sessionId) {
        this.unresolved.delete(event.convId);
      }
    } else if (command.type === "btw_followup") {
      if ("sessionId" in event
          && event.sessionId === command.sessionId
          && "turnId" in event
          && event.turnId === command.turnId) {
        this.unresolved.delete(event.convId);
      }
    } else if (event.type === "btw_closed"
        && (!command.sessionId || event.sessionId === command.sessionId)) {
      this.unresolved.delete(event.convId);
    }
  }
}
