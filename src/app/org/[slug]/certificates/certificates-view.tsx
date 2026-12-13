import Link from "next/link";
import { OrgNav } from "@/components/org-nav";
import { OrgSectionIcon } from "@/components/org-section-icons";
import type { MemberRole } from "@/server/authz/permissions";
import type { ExpirySummary } from "@/server/training/certificate-expiry";
import {
  LEARNER_SEARCH_MAX,
  NUMBER_SEARCH_MAX,
  type RegisterPage,
  type RegisterQuery,
} from "@/server/training/certificate-register";
import type { Program } from "@/server/training/programs";
import {
  REGISTER_SORT_OPTIONS,
  REGISTER_STATUS_OPTIONS,
  certificateDownloadHref,
  displayState,
  registerEmptyText,
  registerHref,
  registerRangeText,
  remainingText,
} from "../_training/certificate-format";
import { StateBadge } from "../_training/certificate-ui";
import { formatDate } from "../_training/ui";

const labelClass = "flex flex-col gap-1.5 text-xs font-medium text-[var(--ui-text-subtle)]";
const input = "ui-input py-1.5";
const actionLink =
  "inline-flex min-h-8 items-center rounded-control text-sm font-medium text-brand-700 hover:underline dark:text-brand-300";

/**
 * Presentational part of the certificate register (the permission check and the database
 * loading stay in page.tsx). Every filter is still a plain GET form field with the same name.
 */
export function CertificatesView({
  slug: s,
  name,
  role,
  query,
  invalidMessages,
  filtered,
  data: d,
  summary,
  programs,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  query: RegisterQuery;
  invalidMessages: string[];
  filtered: boolean;
  data: RegisterPage;
  summary: ExpirySummary;
  programs: Program[];
}) {
  const counts: Record<RegisterQuery["status"], number> = {
    all: summary.active + summary.expired + summary.revoked,
    valid: summary.active,
    expiring_90: summary.within90,
    expiring_60: summary.within60,
    expiring_30: summary.within30,
    expired: summary.expired,
    revoked: summary.revoked,
    no_expiry: summary.noExpiry,
  };
  const pages = Math.max(1, Math.ceil(d.total / query.pageSize));
  const moreOpen =
    Boolean(query.issuedFrom || query.issuedTo || query.expiresFrom || query.expiresTo) ||
    query.sort !== "issued_desc";
  const base = `/org/${encodeURIComponent(s)}`;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={name} role={role} current="certificates" />

      <div className="flex flex-col gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">
            Certificate register
          </h2>
          <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
            Every certificate issued by this organization. Days are counted from now (24-hour days).
          </p>
        </div>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <Stat label="Issued" value={counts.all} />
          <Stat
            label="Valid"
            value={summary.active}
            tone="text-emerald-700 dark:text-emerald-300"
          />
          <Stat
            label="Expiring within 90 days"
            value={summary.within90}
            tone={summary.within90 > 0 ? "text-amber-700 dark:text-amber-300" : undefined}
          />
          <Stat
            label="Expired"
            value={summary.expired}
            tone={summary.expired > 0 ? "text-orange-700 dark:text-orange-300" : undefined}
          />
          <Stat
            label="Revoked"
            value={summary.revoked}
            tone={summary.revoked > 0 ? "text-red-700 dark:text-red-300" : undefined}
          />
        </dl>
      </div>

      {invalidMessages.length > 0 && (
        <div
          role="alert"
          className="rounded-control border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-100"
        >
          <p className="font-medium">Some filters were not valid and were ignored:</p>
          <ul className="mt-1 list-disc pl-5">
            {invalidMessages.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}

      <nav
        aria-label="Certificate status"
        className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 text-sm sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0"
      >
        {REGISTER_STATUS_OPTIONS.map((o) => {
          const current = o.value === query.status;
          return (
            <Link
              key={o.value}
              href={registerHref(s, query, { status: o.value, page: 1 })}
              aria-current={current ? "page" : undefined}
              className={`inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-full border px-3.5 font-medium whitespace-nowrap ${
                current
                  ? "border-brand-700 bg-brand-700 text-white dark:border-brand-400 dark:bg-brand-400 dark:text-brand-950"
                  : "border-[var(--ui-border-strong)] text-[var(--ui-text-muted)] hover:bg-[var(--ui-surface-muted)] hover:text-[var(--ui-text)]"
              }`}
            >
              {o.label}
              <span
                className={`rounded-full px-1.5 text-xs tabular-nums ${
                  current ? "bg-white/20" : "bg-[var(--ui-surface-muted)]"
                }`}
              >
                {counts[o.value]}
              </span>
            </Link>
          );
        })}
      </nav>

      <section aria-labelledby="filters-title" className="flex flex-col gap-2">
        <h3 id="filters-title" className="sr-only">
          Filters
        </h3>
        <form
          method="get"
          action={`${base}/certificates`}
          role="search"
          aria-label="Filter certificates"
          className="ui-card flex flex-col gap-4 p-4 sm:p-5"
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <label className={labelClass}>
              Status
              <select name="status" defaultValue={query.status} className={input}>
                {REGISTER_STATUS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              Program
              <select name="program" defaultValue={query.program ?? ""} className={input}>
                <option value="">All programs</option>
                {programs.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.status === "archived" ? " (archived)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className={labelClass}>
              Learner (name or email)
              <input
                name="learner"
                type="search"
                defaultValue={query.learner ?? ""}
                maxLength={LEARNER_SEARCH_MAX}
                autoComplete="off"
                className={input}
              />
            </label>
            <label className={labelClass}>
              Certificate number
              <input
                name="number"
                type="search"
                defaultValue={query.number ?? ""}
                maxLength={NUMBER_SEARCH_MAX}
                placeholder="CT-2026-…"
                autoComplete="off"
                spellCheck={false}
                className={`${input} font-mono`}
              />
            </label>
          </div>

          {/* Less-used filters. Fields inside a closed <details> are still sent with the form. */}
          <details open={moreOpen} className="group">
            <summary className="inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-control text-sm font-medium text-[var(--ui-text-muted)] select-none hover:text-[var(--ui-text)]">
              <span
                aria-hidden="true"
                className="transition-transform group-open:rotate-90 motion-reduce:transition-none"
              >
                ›
              </span>
              Dates, sorting and page size
            </summary>
            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-6">
              <label className={labelClass}>
                Issued from
                <input
                  name="issuedFrom"
                  type="date"
                  defaultValue={query.issuedFrom ?? ""}
                  className={input}
                />
              </label>
              <label className={labelClass}>
                Issued to
                <input
                  name="issuedTo"
                  type="date"
                  defaultValue={query.issuedTo ?? ""}
                  className={input}
                />
              </label>
              <label className={labelClass}>
                Expires from
                <input
                  name="expiresFrom"
                  type="date"
                  defaultValue={query.expiresFrom ?? ""}
                  className={input}
                />
              </label>
              <label className={labelClass}>
                Expires to
                <input
                  name="expiresTo"
                  type="date"
                  defaultValue={query.expiresTo ?? ""}
                  className={input}
                />
              </label>
              <label className={labelClass}>
                Sort by
                <select name="sort" defaultValue={query.sort} className={input}>
                  {REGISTER_SORT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className={labelClass}>
                Per page
                <select name="pageSize" defaultValue={String(query.pageSize)} className={input}>
                  {[25, 50, 100].map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p className="mt-2 text-xs text-[var(--ui-text-subtle)]">
              Dates are calendar days in UTC and include both ends. An expiry date filter leaves out
              certificates that never expire.
            </p>
          </details>

          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--ui-border)] pt-4">
            <button type="submit" className="ui-btn ui-btn-primary min-h-10 text-sm">
              Apply filters
            </button>
            {(filtered || query.sort !== "issued_desc" || invalidMessages.length > 0) && (
              <Link href={`${base}/certificates`} className="ui-btn ui-btn-ghost min-h-10 text-sm">
                Reset filters
              </Link>
            )}
          </div>
        </form>
      </section>

      <section aria-labelledby="results-title" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 id="results-title" className="text-lg font-semibold text-[var(--ui-text)]">
            Certificates
          </h3>
          <p className="text-sm text-[var(--ui-text-subtle)]" aria-live="polite">
            {registerRangeText(query.page, query.pageSize, d.items.length, d.total)}
          </p>
        </div>

        {d.items.length === 0 ? (
          <div className="ui-card flex flex-col items-center gap-3 border-dashed px-6 py-14 text-center">
            <span
              aria-hidden="true"
              className="flex size-12 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
            >
              <OrgSectionIcon name="certificates" className="size-6" />
            </span>
            <p className="max-w-md text-sm text-[var(--ui-text-muted)]">
              {registerEmptyText(query, filtered)}
            </p>
          </div>
        ) : (
          <div className="ui-card overflow-hidden">
            <table className="w-full border-collapse text-left text-sm">
              <caption className="sr-only">Certificates</caption>
              <thead className="hidden border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-xs tracking-wide text-[var(--ui-text-subtle)] uppercase lg:table-header-group">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Learner and certificate
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Issued
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Expiry
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ui-border)]">
                {d.items.map((c) => {
                  const remaining = remainingText(c);
                  const download = certificateDownloadHref(s, c, "manager");
                  const detail = `${base}/certificates/${encodeURIComponent(c.id)}`;
                  return (
                    <tr
                      key={c.id}
                      className="flex flex-col gap-2 p-4 sm:p-5 lg:table-row lg:p-0 lg:hover:bg-[var(--ui-surface-muted)]"
                    >
                      <td className="lg:px-5 lg:py-4 lg:align-top">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="font-semibold break-words text-[var(--ui-text)]">
                              {c.holderName || "(no name)"}
                            </p>
                            <p className="break-words text-[var(--ui-text-muted)]">
                              {c.title} · {c.programName}
                            </p>
                            <p className="mt-0.5 font-mono text-xs break-all text-[var(--ui-text-subtle)]">
                              {c.number}
                            </p>
                          </div>
                          {/* Phones/tablets: status next to the name. */}
                          <span className="shrink-0 lg:hidden">
                            <StateBadge state={displayState(c)} />
                          </span>
                        </div>
                      </td>
                      <td className="text-xs text-[var(--ui-text-muted)] tabular-nums lg:px-5 lg:py-4 lg:align-top lg:text-sm lg:whitespace-nowrap">
                        <span className="lg:hidden">Issued </span>
                        {formatDate(c.issuedAt)}
                        {c.revokedAt && (
                          <span className="block text-red-700 dark:text-red-300">
                            Revoked {formatDate(c.revokedAt)}
                          </span>
                        )}
                      </td>
                      <td className="text-xs text-[var(--ui-text-muted)] lg:px-5 lg:py-4 lg:align-top lg:text-sm xl:whitespace-nowrap">
                        {remaining}
                        {c.state === "revoked" && c.expiresAt
                          ? `Expiry date ${formatDate(c.expiresAt)}`
                          : ""}
                      </td>
                      <td className="hidden lg:table-cell lg:px-5 lg:py-4 lg:align-top">
                        <StateBadge state={displayState(c)} />
                      </td>
                      <td className="border-t border-[var(--ui-border)] pt-2 lg:border-0 lg:px-5 lg:py-4 lg:align-top">
                        <div className="flex flex-wrap gap-x-4 gap-y-1 lg:grid lg:grid-cols-[auto_auto] lg:justify-end lg:gap-x-4 lg:gap-y-0 lg:whitespace-nowrap">
                          <Link href={detail} className={actionLink}>
                            View and history<span className="sr-only"> for {c.number}</span>
                          </Link>
                          {download && (
                            // Plain <a>: the route handler redirects to a short-lived file link.
                            <a href={download} className={actionLink}>
                              Download PDF
                              <span className="sr-only"> of certificate {c.number}</span>
                            </a>
                          )}
                          <Link
                            href={`${base}/enrollments/${encodeURIComponent(c.enrollmentId)}/progress`}
                            className={actionLink}
                          >
                            Learner progress
                          </Link>
                          {c.state !== "revoked" && (
                            <Link
                              href={`${detail}#revoke`}
                              className="inline-flex min-h-8 items-center rounded-control text-sm font-medium text-red-700 hover:underline dark:text-red-300"
                            >
                              Revoke…<span className="sr-only"> certificate {c.number}</span>
                            </Link>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {(d.total > 0 || query.page > 1) && (
          <nav aria-label="Pages" className="flex flex-wrap items-center gap-2 text-sm">
            {query.page > 1 && (
              <Link
                href={registerHref(s, query, { page: query.page - 1 })}
                className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm"
              >
                ← Previous
              </Link>
            )}
            {d.total > 0 && (
              <span className="px-2 text-[var(--ui-text-subtle)] tabular-nums">
                Page {query.page} of {pages}
              </span>
            )}
            {d.hasNext && (
              <Link
                href={registerHref(s, query, { page: query.page + 1 })}
                className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm"
              >
                Next →
              </Link>
            )}
          </nav>
        )}
      </section>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="ui-card px-4 py-3.5">
      <dt className="text-xs font-medium text-[var(--ui-text-subtle)]">{label}</dt>
      <dd className={`mt-1 text-2xl font-semibold tabular-nums ${tone ?? "text-[var(--ui-text)]"}`}>
        {value}
      </dd>
    </div>
  );
}
