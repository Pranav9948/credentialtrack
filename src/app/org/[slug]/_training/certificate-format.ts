import type { Eligibility } from "@/server/training/eligibility";
import type { CertificateState, CertificateView } from "@/server/training/certificates";
import {
  DEFAULT_REGISTER_QUERY,
  type RegisterQuery,
  type RegisterSort,
  type RegisterStatus,
} from "@/server/training/certificate-register";

/**
 * Certificate wording (Stage 11.6). Wording and button visibility ONLY: PostgreSQL issues,
 * decides eligibility (again, in the issuing transaction) and derives "expired". Hiding the
 * button is a convenience - the database refuses on its own.
 */

/** 2026-12-05 (UTC) - the same format as the other training pages. */
const formatDate = (d: Date) => d.toISOString().slice(0, 10);

export const CERTIFICATE_STATE_LABELS: Record<CertificateState, string> = {
  valid: "Valid",
  expired: "Expired",
  revoked: "Revoked",
};

/** "Never expires" / "Expires 2027-06-30" / "Expired 2026-01-31". */
export function expiryText(c: Pick<CertificateView, "expiresAt" | "state">): string {
  if (!c.expiresAt) return "Never expires";
  return `${c.state === "expired" ? "Expired" : "Expires"} ${formatDate(c.expiresAt)}`;
}

export interface IssueOption {
  /** Show the Issue button. */
  show: boolean;
  /** Why not (shown instead of the button), or "" when it is shown. */
  note: string;
}

/**
 * Should a page offer "Issue certificate"? Only to staff who may issue, only for a CONFIRMED
 * eligible enrollment (the database's decision, Stage 11.5) without a valid certificate.
 */
export function issueOption(
  canIssue: boolean,
  eligibility: Eligibility | null,
  certificates: readonly Pick<CertificateView, "status">[],
): IssueOption {
  if (!canIssue) return { show: false, note: "" };
  if (certificates.some((c) => c.status === "valid")) {
    return { show: false, note: "This enrollment already has a valid certificate." };
  }
  if (!eligibility || !eligibility.consistent) {
    return {
      show: false,
      note: "Eligibility could not be confirmed, so a certificate cannot be issued.",
    };
  }
  if (!eligibility.evaluation.eligible) {
    return { show: false, note: "A certificate can be issued once the learner is eligible." };
  }
  return { show: true, note: "" };
}

/**
 * Stage 11.7: the "Download PDF" link for a certificate, or null when it is not offered. Mirrors
 * app.certificate_download_allowed (drizzle/0031) - the database decides again on every
 * download: managers (owner/admin/coordinator) any certificate; the learner their own unless
 * revoked; everyone else (assessors) none.
 */
export function certificateDownloadHref(
  slug: string,
  certificate: Pick<CertificateView, "id" | "state">,
  viewer: "manager" | "learner" | "other",
): string | null {
  const allowed = viewer === "manager" || (viewer === "learner" && certificate.state !== "revoked");
  return allowed
    ? `/org/${encodeURIComponent(slug)}/certificates/${encodeURIComponent(certificate.id)}/download`
    : null;
}

/** Stage 11.7: the public verification page's headline for each state. */
export const VERIFICATION_HEADLINES: Record<CertificateState, string> = {
  valid: "This certificate is valid.",
  expired: "This certificate has expired.",
  revoked: "This certificate has been revoked.",
};

/**
 * Stage 11.9: the label of the expiry row on public verification. A revoked certificate is
 * never "valid until" anything - its expiry date is shown as plain history.
 */
export function verificationExpiryLabel(state: CertificateState): string {
  if (state === "revoked") return "Expiry date";
  return state === "expired" ? "Expired" : "Valid until";
}

// ------------------------------------------------------------------ Stage 11.8: expiry display

/**
 * What a page shows for a certificate: ONE of four states (never two at once). PostgreSQL
 * calculates the inputs with its own clock: `state` (app.certificate_state: revoked > expired >
 * valid) and `expiryWindow` (app.certificate_expiry_window: 30/60/90 for a valid certificate
 * expiring within 90 days). "Expiring soon" is a valid certificate with a window.
 */
export type DisplayState = "valid" | "expiring_soon" | "expired" | "revoked";

export const DISPLAY_STATE_LABELS: Record<DisplayState, string> = {
  valid: "Valid",
  expiring_soon: "Expiring soon",
  expired: "Expired",
  revoked: "Revoked",
};

export function displayState(c: {
  state: CertificateState;
  expiryWindow: 30 | 60 | 90 | null;
}): DisplayState {
  if (c.state !== "valid") return c.state;
  return c.expiryWindow === null ? "valid" : "expiring_soon";
}

const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/**
 * "Never expires" / "Expires in 12 days (2027-01-05)" / "Expires 2028-01-05" (beyond 90 days) /
 * "Expired today (2026-12-01)" / "Expired 3 days ago (2026-11-28)" / "" for revoked.
 * Days are whole 24-hour days from the database (daysRemaining).
 */
export function remainingText(
  c: Pick<CertificateView, "state" | "expiresAt" | "daysRemaining" | "expiryWindow">,
): string {
  if (c.state === "revoked") return "";
  if (!c.expiresAt || c.daysRemaining === null) return "Never expires";
  const on = formatDate(c.expiresAt);
  if (c.state === "expired") {
    const ago = -c.daysRemaining;
    return ago <= 0 ? `Expired today (${on})` : `Expired ${days(ago)} ago (${on})`;
  }
  if (c.expiryWindow !== null) return `Expires in ${days(c.daysRemaining)} (${on})`;
  return `Expires ${on}`;
}

/** Tabs of the staff expiry page, in order. */
export const EXPIRY_FILTER_OPTIONS = [
  { value: "expiring_30", label: "Within 30 days" },
  { value: "expiring_60", label: "Within 60 days" },
  { value: "expiring_90", label: "Within 90 days" },
  { value: "expired", label: "Expired" },
  { value: "revoked", label: "Revoked" },
  { value: "no_expiry", label: "No expiry date" },
] as const;

export type ExpiryFilterValue = (typeof EXPIRY_FILTER_OPTIONS)[number]["value"];

/** Empty-state text for each list. */
export const EXPIRY_EMPTY_TEXT: Record<ExpiryFilterValue, string> = {
  expiring_30: "No certificates expire in the next 30 days.",
  expiring_60: "No certificates expire in the next 60 days.",
  expiring_90: "No certificates expire in the next 90 days.",
  expired: "No certificates have expired.",
  revoked: "No certificates have been revoked.",
  no_expiry: "No certificates without an expiry date.",
};

/** Link to one page of one list. */
export function expiryListHref(slug: string, filter: ExpiryFilterValue, page = 1): string {
  const base = `/org/${encodeURIComponent(slug)}/certificates?filter=${filter}`;
  return page > 1 ? `${base}&page=${page}` : base;
}

// ------------------------------------------------------------- Stage 11.10: the register

/** Status choices of the staff certificate register, in order. */
export const REGISTER_STATUS_OPTIONS = [
  { value: "all", label: "All" },
  { value: "valid", label: "Valid" },
  { value: "expiring_90", label: "Expiring soon (90 days)" },
  { value: "expiring_60", label: "Within 60 days" },
  { value: "expiring_30", label: "Within 30 days" },
  { value: "expired", label: "Expired" },
  { value: "revoked", label: "Revoked" },
  { value: "no_expiry", label: "No expiry date" },
] as const satisfies readonly { value: RegisterStatus; label: string }[];

export const REGISTER_SORT_OPTIONS = [
  { value: "issued_desc", label: "Newest first" },
  { value: "issued_asc", label: "Oldest first" },
  { value: "expiry_asc", label: "Expiry date (soonest first)" },
  { value: "number_asc", label: "Certificate number" },
  { value: "holder_asc", label: "Holder name" },
] as const satisfies readonly { value: RegisterSort; label: string }[];

/** The query-string names of the register filters (the same names as the API). */
const REGISTER_PARAM_ORDER = [
  "status",
  "program",
  "learner",
  "number",
  "issuedFrom",
  "issuedTo",
  "expiresFrom",
  "expiresTo",
  "sort",
  "page",
  "pageSize",
] as const;

/**
 * Link to the register with these filters (pure). Only non-default values are written, so the
 * plain address is the default view. Changing a filter should reset `page` (pass page: 1).
 */
export function registerHref(
  slug: string,
  query: RegisterQuery,
  changes: Partial<RegisterQuery> = {},
): string {
  const q: RegisterQuery = { ...query, ...changes };
  const params = new URLSearchParams();
  for (const key of REGISTER_PARAM_ORDER) {
    const value = q[key];
    if (value === undefined || value === null || value === "") continue;
    if (value === DEFAULT_REGISTER_QUERY[key]) continue;
    params.set(key, String(value));
  }
  const s = params.toString();
  return `/org/${encodeURIComponent(slug)}/certificates${s ? `?${s}` : ""}`;
}

/** Empty-state text of the register (pure). */
export function registerEmptyText(query: RegisterQuery, filtered: boolean): string {
  if (query.page > 1) return "There is nothing on this page. Go back to the first page.";
  const onlyStatus =
    !query.program &&
    !query.learner &&
    !query.number &&
    !query.issuedFrom &&
    !query.issuedTo &&
    !query.expiresFrom &&
    !query.expiresTo;
  if (!filtered) return "No certificates have been issued in this organization yet.";
  if (onlyStatus && query.status !== "all" && query.status !== "valid") {
    return EXPIRY_EMPTY_TEXT[query.status];
  }
  if (onlyStatus && query.status === "valid") return "No certificates are currently valid.";
  return "No certificates match these filters. Change or reset the filters.";
}

/** "Showing 26-50 of 120 certificates" (pure). */
export function registerRangeText(page: number, pageSize: number, shown: number, total: number) {
  if (total === 0 || shown === 0) return `${total} ${total === 1 ? "certificate" : "certificates"}`;
  const from = (page - 1) * pageSize + 1;
  return `Showing ${from}–${from + shown - 1} of ${total} ${total === 1 ? "certificate" : "certificates"}`;
}

/** Plain-English names of the certificate history events (staff detail page). */
export const HISTORY_LABELS: Record<string, string> = {
  "certificate.issued": "Issued",
  "certificate.document_created": "PDF generated",
  "certificate.downloaded": "PDF downloaded",
  "certificate.download_denied": "Download refused",
  "certificate.expiring_soon": "Expiry reminder threshold reached",
  "certificate.expired": "Expired",
  "certificate.revoked": "Revoked",
};

export const historyLabel = (action: string) => HISTORY_LABELS[action] ?? "Other event";
