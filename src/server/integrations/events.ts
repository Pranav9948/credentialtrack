import "server-only";
import { and, asc, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  INBOUND_EVENT_STATUSES,
  INTEGRATION_EVENT_TYPES,
  auditEvents,
  cohorts,
  inboundEventAttempts,
  inboundEvents,
  integrations,
  memberships,
  users,
  type InboundEventStatus,
  type IntegrationEventType,
  type IntegrationStatus,
} from "@/server/db/schema";
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  UnavailableError,
  databaseErrorCode,
  toAppError,
} from "@/server/errors";
import { isTemporarilyUnavailable, isoDate } from "@/server/training/certificate-register";
import { eventReason } from "./event-reasons";
import { uuidSchema } from "./schemas";

/**
 * Inbound events for Owners and Admins (Stage 13.6 Gate 2,
 * docs/stage-13.6-gate-2-proposal.md). READ-ONLY: nothing here changes data or locks a row, so
 * it never waits for the processor, a replay or an archive, and never holds them up.
 *
 * - Every function takes the caller ALREADY checked for integrations:manage. The organization
 *   comes only from that caller, never from the browser.
 * - The first statement of every transaction asks PostgreSQL again whether the caller is an
 *   active Owner or Admin of an active organization. Row-level security alone would show an
 *   empty list to someone who has just lost access; this refuses instead.
 * - Every query names the organization itself; RLS checks it again.
 * - Columns are listed one by one. Never selected: claim token, lease, payload hash, signing
 *   secret id, the whole payload, the whole result or audit details, e-mail addresses. Error
 *   codes become fixed texts (event-reasons.ts).
 */

type Caller = { user: { id: string }; org: { id: string } };
type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

/** The list reaches the newest 1,000 matches (decision D5). */
export const EVENT_LIST_MAX = 1_000;
export const EVENT_PAGE_SIZES = [25, 50, 100] as const;
export const EVENT_ATTEMPTS_MAX = 60;
export const EVENT_AUDIT_MAX = 50;

const NOT_FOUND = "Event not found.";
const FORBIDDEN = "Only owners and admins can view integration events.";
const UNAVAILABLE = "Events are not available right now. Please try again in a moment.";

// ------------------------------------------------------------------------------- the query

export const EVENT_STATUS_FILTERS = ["all", "needs_attention", ...INBOUND_EVENT_STATUSES] as const;
export type EventStatusFilter = (typeof EVENT_STATUS_FILTERS)[number];

export interface EventQuery {
  status: EventStatusFilter;
  integration?: string;
  type?: IntegrationEventType;
  /** Received on or after / on or before this day (YYYY-MM-DD, UTC, both included). */
  from?: string;
  to?: string;
  page: number;
  pageSize: number;
}

const blankToUndefined = (v: unknown) =>
  v === null || (typeof v === "string" && v.trim() === "") ? undefined : v;

const wholeNumber = (message: string) => z.coerce.number({ message }).int({ message });

const eventFields = {
  status: z.preprocess(
    blankToUndefined,
    z.enum(EVENT_STATUS_FILTERS, { message: "Unknown status." }).default("all"),
  ),
  integration: z.preprocess(
    blankToUndefined,
    z.uuid({ message: "Unknown integration." }).optional(),
  ),
  type: z.preprocess(
    blankToUndefined,
    z.enum(INTEGRATION_EVENT_TYPES, { message: "Unknown event type." }).optional(),
  ),
  from: z.preprocess(blankToUndefined, isoDate.optional()),
  to: z.preprocess(blankToUndefined, isoDate.optional()),
  page: z.preprocess(
    blankToUndefined,
    wholeNumber("The page must be a whole number.")
      .min(1, { message: "The page must be 1 or more." })
      .default(1),
  ),
  pageSize: z.preprocess(
    blankToUndefined,
    wholeNumber("The page size must be 25, 50 or 100.")
      .refine((n) => (EVENT_PAGE_SIZES as readonly number[]).includes(n), {
        message: "The page size must be 25, 50 or 100.",
      })
      .default(EVENT_PAGE_SIZES[0]),
  ),
};

export interface ParsedEventQuery {
  query: EventQuery;
  /** field -> message, for every value that was invalid and therefore ignored. */
  invalid: Record<string, string>;
}

/**
 * The page's query string (pure). An invalid value is IGNORED and reported, the rest still
 * applies; a range that ends before it starts is dropped as a whole. Unknown parameters are
 * ignored; of a repeated parameter the first value counts.
 */
export function parseEventQuery(raw: Record<string, unknown>): ParsedEventQuery {
  const invalid: Record<string, string> = {};
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(eventFields)) {
    const value = Object.hasOwn(raw, key) ? raw[key] : undefined;
    const r = (schema as z.ZodType).safeParse(Array.isArray(value) ? value[0] : value);
    if (r.success) {
      out[key] = r.data;
    } else {
      invalid[key] = r.error.issues[0]?.message ?? "Invalid value.";
      out[key] = (schema as z.ZodType).safeParse(undefined).data;
    }
  }
  const query = out as unknown as EventQuery;
  if (query.from && query.to && query.from > query.to) {
    invalid.to = "The date range ends before it starts.";
    query.from = undefined;
    query.to = undefined;
  }
  return { query, invalid };
}

// ------------------------------------------------------------------------------- results

export interface EventIntegration {
  id: string;
  name: string;
  status: IntegrationStatus;
}

export interface EventListItem {
  id: string;
  type: IntegrationEventType;
  integration: EventIntegration;
  status: InboundEventStatus;
  attempts: number;
  maxAttempts: number;
  replayCount: number;
  receivedAt: Date;
  /** End of the newest attempt, or its start while it is still running. */
  lastProcessedAt: Date | null;
  /** Only while the event waits (pending, retrying); otherwise the stored time is old. */
  nextRetryAt: Date | null;
  /** Plain-language text of the last error; never the code. */
  reason: string | null;
}

export interface EventList {
  items: EventListItem[];
  /** Matches, at most EVENT_LIST_MAX. */
  total: number;
  /** There are more matches than the list can reach. */
  limited: boolean;
  /** The page really shown (a page after the last one becomes the last one). */
  page: number;
  pageSize: number;
  /** The integration filter is not one of this organization's integrations and was not applied. */
  integrationIgnored: boolean;
  /** Choices for the integration filter, archived ones too. */
  integrations: EventIntegration[];
}

export type EventAttemptOutcome =
  "succeeded" | "transient_error" | "permanent_error" | "lease_expired";

export interface EventAttempt {
  /** 0 = the original delivery, 1 = the first replay, ... */
  replayNo: number;
  attemptNo: number;
  startedAt: Date;
  finishedAt: Date | null;
  /** null = still running. */
  outcome: EventAttemptOutcome | null;
  reason: string | null;
}

export interface EventAuditEntry {
  action: "replayed" | "dead_lettered";
  at: Date;
  actor: { kind: "member"; name: string } | { kind: "former_member" } | { kind: "system" };
  replayNo: number | null;
  /** How the replay was asked for. "api" acts in the name of the integration's acting member. */
  source: "web" | "api" | null;
}

export interface EventDetail extends EventListItem {
  deliveryId: string;
  completedAt: Date | null;
  /** When the event's data was deleted by the retention rule; null = still stored. */
  dataDeletedAt: Date | null;
  /**
   * Enrollment events only. A name is looked up inside this organization only; null = not found
   * here (the sender may have named anything), or the data was deleted.
   */
  request: {
    cohort: { id: string; name: string } | null;
    learner: { id: string; name: string } | null;
  } | null;
  result: "created" | "already_enrolled" | "pong" | null;
  /** Newest first. */
  history: EventAttempt[];
  moreHistory: boolean;
  /** Replays and dead letters, newest first. */
  audit: EventAuditEntry[];
  moreAudit: boolean;
}

// ------------------------------------------------------------------------------- helpers

/** Any failure -> a safe AppError. */
function eventErrorFor(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (isTemporarilyUnavailable(error)) return new UnavailableError(UNAVAILABLE, { cause: error });
  if (databaseErrorCode(error) === "42501") return new ForbiddenError(FORBIDDEN, { cause: error });
  return toAppError(error);
}

/**
 * One read-only REPEATABLE READ transaction, so all parts of an answer belong together. The
 * role is checked in that same snapshot, before anything else is read.
 */
async function readAsManager<T>(caller: Caller, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await withDbContext(
      { userId: caller.user.id, organizationId: caller.org.id },
      async (tx) => {
        const { rows } = await tx.execute<{ allowed: boolean }>(
          sql`SELECT app.has_org_role(${caller.org.id}::uuid,
                                      ARRAY['owner', 'admin']::public.member_role[]) AS allowed`,
        );
        if (rows[0]?.allowed !== true) throw new ForbiddenError(FORBIDDEN);
        return fn(tx);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  } catch (error) {
    throw eventErrorFor(error);
  }
}

const DAY_MS = 24 * 60 * 60_000;
const startOfDay = (day: string) => new Date(`${day}T00:00:00Z`);

const isWaiting = (status: InboundEventStatus) => status === "pending" || status === "retrying";

const oneOf = <T extends string>(values: readonly T[], v: string | null): T | null =>
  (values as readonly (string | null)[]).includes(v) ? (v as T) : null;

/** The columns of a list item (always with the integration joined). */
const itemColumns = {
  id: inboundEvents.id,
  type: inboundEvents.eventType,
  integrationId: integrations.id,
  integrationName: integrations.name,
  integrationStatus: integrations.status,
  status: inboundEvents.status,
  attempts: inboundEvents.attempts,
  maxAttempts: inboundEvents.maxAttempts,
  replayCount: inboundEvents.replayCount,
  receivedAt: inboundEvents.receivedAt,
  nextAttemptAt: inboundEvents.nextAttemptAt,
  lastErrorCode: inboundEvents.lastErrorCode,
};

/** The event's own integration, in the same organization. */
const ownIntegration = and(
  eq(integrations.organizationId, inboundEvents.organizationId),
  eq(integrations.id, inboundEvents.integrationId),
);

interface ItemRow {
  id: string;
  type: string;
  integrationId: string;
  integrationName: string;
  integrationStatus: IntegrationStatus;
  status: InboundEventStatus;
  attempts: number;
  maxAttempts: number;
  replayCount: number;
  receivedAt: Date;
  nextAttemptAt: Date;
  lastErrorCode: string | null;
}

function toItem(r: ItemRow, lastProcessedAt: Date | null): EventListItem {
  return {
    id: r.id,
    type: r.type as IntegrationEventType, // CHECK constraint inbound_events_event_type
    integration: { id: r.integrationId, name: r.integrationName, status: r.integrationStatus },
    status: r.status,
    attempts: r.attempts,
    maxAttempts: r.maxAttempts,
    replayCount: r.replayCount,
    receivedAt: r.receivedAt,
    lastProcessedAt,
    nextRetryAt: isWaiting(r.status) ? r.nextAttemptAt : null,
    reason: eventReason(r.lastErrorCode),
  };
}

// ------------------------------------------------------------------------------- list

/** One page of the organization's events, newest first. */
export async function listEvents(caller: Caller, query: EventQuery): Promise<EventList> {
  const orgId = caller.org.id;
  return readAsManager(caller, async (tx) => {
    const choices: EventIntegration[] = await tx
      .select({ id: integrations.id, name: integrations.name, status: integrations.status })
      .from(integrations)
      .where(eq(integrations.organizationId, orgId))
      .orderBy(asc(integrations.name), asc(integrations.id));

    const integration = query.integration?.toLowerCase();
    const known = integration !== undefined && choices.some((c) => c.id === integration);

    const conditions: SQL[] = [eq(inboundEvents.organizationId, orgId)];
    if (known) conditions.push(eq(inboundEvents.integrationId, integration));
    if (query.type) conditions.push(eq(inboundEvents.eventType, query.type));
    if (query.status === "needs_attention") {
      conditions.push(inArray(inboundEvents.status, ["failed", "dead_lettered"]));
    } else if (query.status !== "all") {
      conditions.push(eq(inboundEvents.status, query.status));
    }
    if (query.from) conditions.push(gte(inboundEvents.receivedAt, startOfDay(query.from)));
    if (query.to) {
      const dayAfter = new Date(startOfDay(query.to).getTime() + DAY_MS);
      conditions.push(lt(inboundEvents.receivedAt, dayAfter));
    }

    // One scan answers three questions: how many, are there more, and which ids are on the page.
    const found = await tx
      .select({ id: inboundEvents.id })
      .from(inboundEvents)
      .where(and(...conditions))
      .orderBy(desc(inboundEvents.receivedAt), desc(inboundEvents.id))
      .limit(EVENT_LIST_MAX + 1);

    const total = Math.min(found.length, EVENT_LIST_MAX);
    const { pageSize } = query;
    const page = Math.min(query.page, Math.max(1, Math.ceil(total / pageSize)));
    const ids = found
      .slice(0, EVENT_LIST_MAX)
      .slice((page - 1) * pageSize, page * pageSize)
      .map((r) => r.id);

    return {
      items: await loadItems(tx, orgId, ids),
      total,
      limited: found.length > EVENT_LIST_MAX,
      page,
      pageSize,
      integrationIgnored: integration !== undefined && !known,
      integrations: choices,
    };
  });
}

async function loadItems(tx: Tx, orgId: string, ids: string[]): Promise<EventListItem[]> {
  if (ids.length === 0) return [];
  const newest = tx
    .select({
      startedAt: inboundEventAttempts.startedAt,
      finishedAt: inboundEventAttempts.finishedAt,
    })
    .from(inboundEventAttempts)
    .where(
      and(
        eq(inboundEventAttempts.organizationId, orgId),
        eq(inboundEventAttempts.eventId, inboundEvents.id),
      ),
    )
    .orderBy(desc(inboundEventAttempts.replayNo), desc(inboundEventAttempts.attemptNo))
    .limit(1)
    .as("newest");
  const rows = await tx
    .select({ ...itemColumns, startedAt: newest.startedAt, finishedAt: newest.finishedAt })
    .from(inboundEvents)
    .innerJoin(integrations, ownIntegration)
    .leftJoinLateral(newest, sql`true`)
    .where(and(eq(inboundEvents.organizationId, orgId), inArray(inboundEvents.id, ids)))
    .orderBy(desc(inboundEvents.receivedAt), desc(inboundEvents.id));
  return rows.map(({ startedAt, finishedAt, ...r }) => toItem(r, finishedAt ?? startedAt));
}

// ------------------------------------------------------------------------------- detail

/**
 * One event with its attempts and audit entries. An invalid, unknown or foreign id gives the
 * same answer.
 */
export async function getEvent(caller: Caller, eventId: string): Promise<EventDetail> {
  const orgId = caller.org.id;
  return readAsManager(caller, async (tx) => {
    if (!uuidSchema.safeParse(eventId).success) throw new NotFoundError(NOT_FOUND);
    const [row] = await tx
      .select({
        ...itemColumns,
        deliveryId: inboundEvents.deliveryId,
        completedAt: inboundEvents.completedAt,
        dataDeletedAt: inboundEvents.payloadPurgedAt,
        // Single fields, by name: the payload and the result never leave PostgreSQL as a whole.
        cohortId: sql<string | null>`${inboundEvents.payload} ->> 'cohortId'`,
        learnerId: sql<string | null>`${inboundEvents.payload} ->> 'learnerId'`,
        outcome: sql<string | null>`${inboundEvents.resultRef} ->> 'outcome'`,
        pingResult: sql<string | null>`${inboundEvents.resultRef} ->> 'result'`,
      })
      .from(inboundEvents)
      .innerJoin(integrations, ownIntegration)
      .where(and(eq(inboundEvents.organizationId, orgId), eq(inboundEvents.id, eventId)))
      .limit(1);
    if (!row) throw new NotFoundError(NOT_FOUND);

    const attempts = await tx
      .select({
        replayNo: inboundEventAttempts.replayNo,
        attemptNo: inboundEventAttempts.attemptNo,
        startedAt: inboundEventAttempts.startedAt,
        finishedAt: inboundEventAttempts.finishedAt,
        outcome: inboundEventAttempts.outcome,
        errorCode: inboundEventAttempts.errorCode,
      })
      .from(inboundEventAttempts)
      .where(
        and(
          eq(inboundEventAttempts.organizationId, orgId),
          eq(inboundEventAttempts.eventId, row.id),
        ),
      )
      .orderBy(desc(inboundEventAttempts.replayNo), desc(inboundEventAttempts.attemptNo))
      .limit(EVENT_ATTEMPTS_MAX + 1);
    const audit = await loadAudit(tx, orgId, row.id);
    const newest = attempts[0];

    return {
      ...toItem(row, newest ? (newest.finishedAt ?? newest.startedAt) : null),
      deliveryId: row.deliveryId,
      completedAt: row.completedAt,
      dataDeletedAt: row.dataDeletedAt,
      request:
        row.type === "enrollment.requested"
          ? {
              cohort: await findCohort(tx, orgId, row.cohortId),
              learner: await findMember(tx, orgId, row.learnerId),
            }
          : null,
      result:
        oneOf(["created", "already_enrolled"], row.outcome) ?? oneOf(["pong"], row.pingResult),
      history: attempts.slice(0, EVENT_ATTEMPTS_MAX).map(({ errorCode, outcome, ...a }) => ({
        ...a,
        outcome: outcome as EventAttemptOutcome | null, // CHECK inbound_event_attempts_outcome
        reason: eventReason(errorCode),
      })),
      moreHistory: attempts.length > EVENT_ATTEMPTS_MAX,
      audit: audit.slice(0, EVENT_AUDIT_MAX),
      moreAudit: audit.length > EVENT_AUDIT_MAX,
    };
  });
}

const REPLAYED = "integration.event_replayed";
const DEAD_LETTERED = "integration.event_dead_lettered";

async function loadAudit(tx: Tx, orgId: string, eventId: string): Promise<EventAuditEntry[]> {
  const rows = await tx
    .select({
      action: auditEvents.action,
      at: auditEvents.createdAt,
      memberId: memberships.userId,
      name: users.name,
      replayNo: sql<string | null>`${auditEvents.details} ->> 'replayNo'`,
      source: sql<string | null>`${auditEvents.details} ->> 'source'`,
    })
    .from(auditEvents)
    // The name of a member of THIS organization only.
    .leftJoin(
      memberships,
      and(
        eq(memberships.organizationId, auditEvents.organizationId),
        eq(memberships.userId, auditEvents.actorUserId),
      ),
    )
    .leftJoin(users, eq(users.id, memberships.userId))
    .where(
      and(
        eq(auditEvents.organizationId, orgId),
        eq(auditEvents.targetType, "inbound_event"),
        eq(auditEvents.targetId, eventId),
        inArray(auditEvents.action, [REPLAYED, DEAD_LETTERED]),
      ),
    )
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(EVENT_AUDIT_MAX + 1);
  return rows.map((r) => {
    const replayed = r.action === REPLAYED;
    return {
      action: replayed ? "replayed" : "dead_lettered",
      at: r.at,
      actor: r.memberId
        ? { kind: "member", name: r.name ?? "" }
        : // Dead letters are written by the processor; a replay always had a person.
          { kind: replayed ? "former_member" : "system" },
      replayNo: replayed && /^\d{1,3}$/.test(r.replayNo ?? "") ? Number(r.replayNo) : null,
      source: replayed ? oneOf(["web", "api"], r.source) : null,
    };
  });
}

/** The sender chose this id: it is looked up inside the organization only. */
async function findCohort(tx: Tx, orgId: string, id: string | null) {
  if (!uuidSchema.safeParse(id).success) return null;
  const [cohort] = await tx
    .select({ id: cohorts.id, name: cohorts.name })
    .from(cohorts)
    .where(and(eq(cohorts.organizationId, orgId), eq(cohorts.id, id as string)))
    .limit(1);
  return cohort ?? null;
}

async function findMember(tx: Tx, orgId: string, id: string | null) {
  if (!uuidSchema.safeParse(id).success) return null;
  const [member] = await tx
    .select({ id: users.id, name: users.name })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.organizationId, orgId), eq(memberships.userId, id as string)))
    .limit(1);
  return member ?? null;
}
