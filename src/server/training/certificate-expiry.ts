import "server-only";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { withDbContext } from "@/server/db/context";
import { ForbiddenError, fromDatabaseError } from "@/server/errors";
import {
  CERTIFICATE_STATES,
  type CertificateState,
  type ExpiryWindow,
  toDays,
  toExpiryWindow,
} from "./certificates";
import { dbContext, type OrgActor } from "./common";

/**
 * Certificate expiry lists for staff (Stage 11.8). PostgreSQL decides and calculates everything
 * (drizzle/0032): who may see the lists (owner, admin, coordinator - certificates:issue), the
 * organization (the session's only), the database clock, the windows and the days remaining.
 * This module validates the query string, calls app.certificate_expiry_summary /
 * app.certificate_expiry_list in ONE read-only snapshot and maps the rows. The verification
 * code is never selected.
 */
type Actor = OrgActor & { role: OrgAccess["role"] };

export const EXPIRY_FILTERS = [
  "expiring_30",
  "expiring_60",
  "expiring_90",
  "expired",
  "revoked",
  "no_expiry",
] as const;
export type ExpiryFilter = (typeof EXPIRY_FILTERS)[number];

export const EXPIRY_PAGE_SIZE = 25;
/** The database refuses offsets beyond 100,000; pages are capped accordingly. */
export const MAX_EXPIRY_PAGE = Math.floor(100_000 / EXPIRY_PAGE_SIZE) + 1;

const blankToUndefined = (v: unknown) =>
  v === "" || v === null || Array.isArray(v) ? undefined : v;

/** The page's query string. Invalid values fall back to the defaults (never reach the database). */
export const expiryQuerySchema = z.object({
  filter: z.preprocess(blankToUndefined, z.enum(EXPIRY_FILTERS).default("expiring_30")),
  page: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1).max(MAX_EXPIRY_PAGE).default(1),
  ),
});
export type ExpiryQuery = z.infer<typeof expiryQuerySchema>;

/** Parses the query string; anything invalid becomes the default view (pure). */
export function parseExpiryQuery(raw: Record<string, unknown>): {
  query: ExpiryQuery;
  valid: boolean;
} {
  const parsed = expiryQuerySchema.safeParse({ filter: raw.filter, page: raw.page });
  return parsed.success
    ? { query: parsed.data, valid: true }
    : { query: { filter: "expiring_30", page: 1 }, valid: false };
}

export interface ExpirySummary {
  /** Valid (not expired, not revoked), including those expiring soon and those without expiry. */
  active: number;
  noExpiry: number;
  within30: number;
  within60: number;
  within90: number;
  expired: number;
  revoked: number;
}

export interface ExpiryListItem {
  id: string;
  enrollmentId: string;
  number: string;
  title: string;
  holderName: string;
  programName: string;
  issuedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  state: CertificateState;
  expiryWindow: ExpiryWindow | null;
  daysRemaining: number | null;
}

export interface ExpiryPage {
  summary: ExpirySummary;
  items: ExpiryListItem[];
  query: ExpiryQuery;
  pageSize: number;
  /** All rows matching the filter (0 when the page is past the end). */
  total: number;
  hasNext: boolean;
}

interface SummaryRow extends Record<string, unknown> {
  active: number;
  no_expiry: number;
  within_30: number;
  within_60: number;
  within_90: number;
  expired: number;
  revoked: number;
}

interface ListRow extends Record<string, unknown> {
  certificate_id: string;
  enrollment_id: string;
  certificate_number: string;
  certificate_title: string;
  holder_name: string;
  program_name: string;
  issued_at: Date | string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  state: string;
  expiry_window: number | string | null;
  days_remaining: number | string | null;
  total_count: number | string;
}

const date = (v: Date | string): Date => {
  const d = new Date(
    typeof v === "string"
      ? v.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T").replace(/([+-]\d{2})$/, "$1:00")
      : v,
  );
  if (Number.isNaN(d.getTime())) throw new Error("Certificate: invalid date");
  return d;
};

const EMPTY_SUMMARY: ExpirySummary = {
  active: 0,
  noExpiry: 0,
  within30: 0,
  within60: 0,
  within90: 0,
  expired: 0,
  revoked: 0,
};

/** Maps the summary row (pure; exported for tests). No row -> all zero. */
export function toExpirySummary(rows: readonly SummaryRow[]): ExpirySummary {
  const r = rows[0];
  if (!r) return { ...EMPTY_SUMMARY };
  const n = (v: unknown) => toDays(v) ?? 0;
  return {
    active: n(r.active),
    noExpiry: n(r.no_expiry),
    within30: n(r.within_30),
    within60: n(r.within_60),
    within90: n(r.within_90),
    expired: n(r.expired),
    revoked: n(r.revoked),
  };
}

/** Maps one list row (pure; exported for tests). */
export function toExpiryListItem(r: ListRow): ExpiryListItem {
  if (!(CERTIFICATE_STATES as readonly string[]).includes(r.state)) {
    throw new Error("Certificate: unknown state");
  }
  return {
    id: r.certificate_id,
    enrollmentId: r.enrollment_id,
    number: r.certificate_number,
    title: r.certificate_title,
    holderName: r.holder_name,
    programName: r.program_name,
    issuedAt: date(r.issued_at),
    expiresAt: r.expires_at === null ? null : date(r.expires_at),
    revokedAt: r.revoked_at === null ? null : date(r.revoked_at),
    state: r.state as CertificateState,
    expiryWindow: toExpiryWindow(r.expiry_window),
    daysRemaining: toDays(r.days_remaining),
  };
}

/**
 * The staff expiry page: the summary counts and one page of the chosen list, from the same
 * database snapshot (REPEATABLE READ, read only), so the counts and the rows agree.
 */
export async function getCertificateExpiryPage(
  actor: Actor,
  query: ExpiryQuery,
): Promise<ExpiryPage> {
  if (!hasPermission(actor.role, "certificates:issue")) {
    throw new ForbiddenError("Only coordinators, admins and owners can view certificate expiry.");
  }
  const offset = (query.page - 1) * EXPIRY_PAGE_SIZE;
  try {
    return await withDbContext(
      dbContext(actor),
      async (tx) => {
        const summary = await tx.execute<SummaryRow>(
          sql`SELECT * FROM app.certificate_expiry_summary(${actor.org.id}::uuid)`,
        );
        const list = await tx.execute<ListRow>(
          sql`SELECT * FROM app.certificate_expiry_list(${actor.org.id}::uuid, ${query.filter},
                ${EXPIRY_PAGE_SIZE}::integer, ${offset}::integer)`,
        );
        const total = list.rows.length > 0 ? (toDays(list.rows[0].total_count) ?? 0) : 0;
        return {
          summary: toExpirySummary(summary.rows),
          items: list.rows.map(toExpiryListItem),
          query,
          pageSize: EXPIRY_PAGE_SIZE,
          total,
          hasNext: offset + list.rows.length < total,
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  } catch (error) {
    throw fromDatabaseError(error) ?? error;
  }
}
