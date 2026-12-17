import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  RateLimitedError,
  RuleViolationError,
  UnavailableError,
  ValidationError,
  databaseError,
  toAppError,
} from "@/server/errors";
import { logger } from "@/server/log/logger";
import { createRateLimiter } from "@/server/rate-limit";
import { isTemporarilyUnavailable } from "@/server/training/certificate-register";
import { uuidSchema } from "./schemas";

/**
 * Replay of a failed event by an Owner or Admin (Stage 13.6 Gate 4,
 * docs/stage-13.6-gate-4-proposal.md). events.ts stays read-only; the only change is made here.
 *
 * PostgreSQL decides: app.integration_admin_replay checks the role, locks the integration and
 * then the event, checks every replay rule, changes the event and writes the audit entry.
 * The caller was ALREADY checked for integrations:manage; the organization comes only from that
 * caller, never from the browser.
 */
type Caller = { user: { id: string }; org: { id: string } };

/** 30 replays per user in 10 minutes, per server process. Refused attempts count too. */
export const eventReplayLimiter = createRateLimiter({ max: 30, windowMs: 10 * 60_000 });

const log = logger.child({ component: "event-replay" });

const NOT_FOUND = "Event not found.";
const FORBIDDEN = "Only owners and admins can replay events.";
const INACTIVE =
  "The integration is disabled or archived. Only events of active integrations can be replayed.";
const STALE = "This event was replayed after you opened the page. Check its current status first.";
const BUSY = "The event is being changed right now. Nothing was replayed. Please try again.";
const UNCONFIRMED =
  "We could not confirm whether the event was replayed. Check its status before you try again.";

/** The refusals of the database functions (0048, 0049, 0055): SQLSTATE, then the exact word. */
const REFUSALS: Record<string, Record<string, (options: { cause: unknown }) => AppError>> = {
  P0002: { event_not_found: (o) => new NotFoundError(NOT_FOUND, o) },
  "23514": {
    event_not_replayable: (o) =>
      new RuleViolationError(
        "This event is already waiting or finished. The page shows its current status.",
        o,
      ),
    event_payload_purged: (o) =>
      new RuleViolationError(
        "The details of this event were deleted, so it cannot be replayed.",
        o,
      ),
    event_replay_limit: (o) =>
      new RuleViolationError(
        "This event was already replayed 100 times and cannot be replayed again.",
        o,
      ),
  },
  "42501": {
    integration_inactive: (o) => new RuleViolationError(INACTIVE, o),
    integration_not_found: (o) => new RuleViolationError(INACTIVE, o),
    organization_inactive: (o) => new ForbiddenError("This organization is suspended.", o),
    scope_not_allowed: (o) =>
      new RuleViolationError("The integration no longer has the permission for this event.", o),
    event_type_not_allowed: (o) =>
      new RuleViolationError("The integration no longer accepts this type of event.", o),
    acting_member_invalid: (o) =>
      new RuleViolationError(
        "The member this integration acts for no longer has access. Choose another member first.",
        o,
      ),
  },
};

/** What pg reports for every query after the connection broke, also for the ROLLBACK. */
const CONNECTION_LOST = /is not queryable|Connection terminated|Query read timeout/;

function connectionLost(error: unknown): boolean {
  if (isTemporarilyUnavailable(error)) return true;
  for (let e = error, depth = 0; e instanceof Error && depth < 4; depth++, e = e.cause) {
    if (CONNECTION_LOST.test(e.message) && !databaseError(e)) return true;
  }
  return false;
}

/** Any failure -> a safe text. Database text is only compared, never shown or logged. */
function replayErrorFor(error: unknown, committing: boolean): AppError {
  if (error instanceof AppError) return error;
  const options = { cause: error };
  const db = databaseError(error);
  const problem = (message: string) =>
    log.error({ errorName: (error as Error)?.name ?? "unknown", code: db?.code }, message);

  // Once COMMIT was sent, a failure does not tell whether PostgreSQL saved the replay.
  if (committing || connectionLost(error)) {
    problem("Event replay could not be confirmed");
    return new UnavailableError(UNCONFIRMED, options);
  }
  if (db) {
    const words = REFUSALS[db.code];
    if (words && db.rawMessage && Object.hasOwn(words, db.rawMessage)) {
      return words[db.rawMessage](options);
    }
    if (db.code === "42501") return new ForbiddenError(FORBIDDEN, options);
    if (db.code === "57014") return new ConflictError(BUSY, options);
    if (db.code === "40P01" || db.code === "40001") return toAppError(error);
  }
  problem("Event replay failed");
  return new InternalError(undefined, options);
}

const shownReplayNoSchema = z.number().int().min(0).max(100);

/**
 * Puts the event back in the queue. `shownReplayNo` is the replay number the user saw: if the
 * event was replayed since, nothing happens.
 *
 * One READ COMMITTED transaction. Everything is checked again AFTER the database function, when
 * the event is locked by us: the function may have waited for a lock, and the user's access or
 * the event may have changed meanwhile. Each statement sees the newest committed data. A failed
 * check throws, which rolls back the replay together with its audit entry.
 */
export async function replayEvent(
  caller: Caller,
  { eventId, shownReplayNo }: { eventId: string; shownReplayNo: number },
): Promise<void> {
  if (!uuidSchema.safeParse(eventId).success) throw new NotFoundError(NOT_FOUND);
  if (!shownReplayNoSchema.safeParse(shownReplayNo).success) throw new ValidationError();
  if (!eventReplayLimiter.take(caller.user.id)) {
    throw new RateLimitedError("Too many replays in a short time. Please wait a few minutes.");
  }

  const orgId = caller.org.id;
  let committing = false;
  try {
    await withDbContext(
      { userId: caller.user.id, organizationId: orgId },
      async (tx) => {
        await tx.execute(
          sql`SELECT app.integration_admin_replay(${orgId}::uuid, ${eventId}::uuid)`,
        );
        const { rows } = await tx.execute<{ allowed: boolean; replay_no: number | null }>(sql`
          SELECT app.has_org_role(${orgId}::uuid,
                                  ARRAY['owner', 'admin']::public.member_role[]) AS allowed,
                 (SELECT e.replay_count FROM public.inbound_events e
                   WHERE e.organization_id = ${orgId}::uuid AND e.id = ${eventId}::uuid) AS replay_no
        `);
        if (rows[0]?.allowed !== true) throw new ForbiddenError(FORBIDDEN);
        if (rows[0].replay_no !== shownReplayNo + 1) throw new ConflictError(STALE);
        committing = true; // nothing but COMMIT follows
      },
      { isolationLevel: "read committed", accessMode: "read write" },
    );
  } catch (error) {
    throw replayErrorFor(error, committing);
  }
}
