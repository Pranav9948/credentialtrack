import { classifyProcessorError, type Classified } from "./classify";
import { isProcessorEventType } from "./handlers";
import { ProcessorRoleError, type ClaimedEvent, type ProcessorStore } from "./store";

/**
 * Stage 13.5 - the event processor core (design 10.2). The same code will run in the AWS
 * processor Lambda (Stage 13.8) and in the local worker command.
 *
 * One event at a time (decision D4): claim one (T1), process it in one transaction (T2); on an
 * error classify it and record the failure (T3). Nothing is held between events, so stopping
 * at any point leaves at most one claimed event, which its lease returns to the queue.
 *
 *  - claim_lost (the claim is no longer ours): write NOTHING.
 *  - retryable / permanent: processor_fail_event. If that is refused with claim_invalid the
 *    claim was lost meanwhile: write nothing either.
 *  - a failure while recording a failure: logged; the lease expires and the expired-lease step
 *    records the attempt (lease_expired) and retries or dead-letters it.
 *
 * Logs carry ids, the event type, outcome words, our error codes and SQLSTATEs only - never the
 * payload, the claim token, PostgreSQL message/detail text, learner or cohort ids, or the
 * connection string (rule 8).
 */

export interface ProcessorLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

export interface ProcessorRunOptions {
  /** No new event is claimed once less than `reserveMs` of this budget is left. */
  budgetMs?: number;
  /** Time one event may need at most (T2 statement timeout + T3 + margin). */
  reserveMs?: number;
  /** Upper bound on events per run. */
  maxEvents?: number;
  signal?: AbortSignal;
}

export interface ProcessorRunSummary {
  claimed: number;
  succeeded: number;
  retrying: number;
  failed: number;
  deadLettered: number;
  claimLost: number;
  /** Failures that could not be recorded (left to the lease). */
  unrecorded: number;
  /** Why the run stopped. */
  stopped: "idle" | "budget" | "max_events" | "aborted" | "claim_error";
}

export interface ProcessorDeps {
  store: ProcessorStore;
  log: ProcessorLogger;
  /** Milliseconds clock (tests). */
  now?: () => number;
}

export const DEFAULT_BUDGET_MS = 90_000;
export const DEFAULT_RESERVE_MS = 35_000;
export const DEFAULT_MAX_EVENTS = 500;

export async function runEventProcessor(
  deps: ProcessorDeps,
  options: ProcessorRunOptions = {},
): Promise<ProcessorRunSummary> {
  const now = deps.now ?? Date.now;
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const reserveMs = Math.min(options.reserveMs ?? DEFAULT_RESERVE_MS, budgetMs);
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  const started = now();
  const summary: ProcessorRunSummary = {
    claimed: 0,
    succeeded: 0,
    retrying: 0,
    failed: 0,
    deadLettered: 0,
    claimLost: 0,
    unrecorded: 0,
    stopped: "idle",
  };

  for (;;) {
    if (options.signal?.aborted) {
      summary.stopped = "aborted";
      break;
    }
    if (summary.claimed >= maxEvents) {
      summary.stopped = "max_events";
      break;
    }
    if (now() - started > budgetMs - reserveMs) {
      summary.stopped = "budget";
      break;
    }

    let event: ClaimedEvent | null;
    try {
      event = await deps.store.claimOne();
    } catch (error) {
      if (error instanceof ProcessorRoleError) throw error; // configuration: stop loudly
      deps.log.error(safeFields(classifyProcessorError(error)), "Event claim failed");
      summary.stopped = "claim_error";
      break;
    }
    if (!event) {
      summary.stopped = "idle";
      break;
    }
    summary.claimed++;
    await processOne(deps, event, summary, now);
  }

  deps.log.info({ ...summary, durationMs: now() - started }, "Event processor run finished");
  return summary;
}

async function processOne(
  deps: ProcessorDeps,
  event: ClaimedEvent,
  summary: ProcessorRunSummary,
  now: () => number,
): Promise<void> {
  const started = now();
  const ids = { eventId: event.eventId, eventType: safeType(event.eventType) };

  let failure: Classified;
  if (!isProcessorEventType(event.eventType)) {
    failure = { kind: "permanent", code: "unknown_event_type" };
  } else {
    try {
      const result = await deps.store.process(event);
      summary.succeeded++;
      deps.log.info(
        { ...ids, outcome: result.outcome, durationMs: now() - started },
        "Event processed",
      );
      return;
    } catch (error) {
      if (error instanceof ProcessorRoleError) throw error;
      failure = classifyProcessorError(error);
    }
  }

  if (failure.kind === "claim_lost") {
    summary.claimLost++;
    deps.log.warn({ ...ids, ...safeFields(failure) }, "Event claim lost; nothing written");
    return;
  }

  try {
    const recorded = await deps.store.fail(event, failure.code, failure.kind === "permanent");
    if (recorded.status === "retrying") summary.retrying++;
    else if (recorded.status === "failed") summary.failed++;
    else summary.deadLettered++;
    const level = recorded.status === "retrying" ? "warn" : "error";
    deps.log[level](
      { ...ids, ...safeFields(failure), status: recorded.status, durationMs: now() - started },
      "Event processing failed",
    );
  } catch (error) {
    if (error instanceof ProcessorRoleError) throw error;
    const second = classifyProcessorError(error);
    if (second.kind === "claim_lost") {
      summary.claimLost++;
      deps.log.warn(
        { ...ids, ...safeFields(failure), claim: "lost" },
        "Event claim lost before the failure was recorded; nothing written",
      );
      return;
    }
    summary.unrecorded++;
    deps.log.error(
      { ...ids, ...safeFields(failure), recordError: second.code, recordSqlState: second.sqlstate },
      "Event failure could not be recorded; the lease will return it to the queue",
    );
  }
}

function safeFields(c: Classified): Record<string, unknown> {
  return c.sqlstate
    ? { kind: c.kind, code: c.code, sqlstate: c.sqlstate }
    : { kind: c.kind, code: c.code };
}

/** Event types are short identifiers; anything else is not echoed into logs. */
function safeType(type: string): string {
  return /^[a-z][a-z0-9_.]{0,63}$/.test(type) ? type : "invalid";
}
