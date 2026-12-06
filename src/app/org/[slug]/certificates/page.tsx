import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import {
  LEARNER_SEARCH_MAX,
  NUMBER_SEARCH_MAX,
  type RegisterQuery,
  getCertificateRegister,
  hasRegisterFilters,
  parseRegisterQuery,
} from "@/server/training/certificate-register";
import { listPrograms } from "@/server/training/programs";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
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
import { ServiceUnavailable, StateBadge, isServiceUnavailable } from "../_training/certificate-ui";
import { Section, formatDate, inputClass, listClass } from "../_training/ui";

export const metadata = { title: "Certificates" };

/**
 * The staff certificate register (Stage 11.10; Stage 11.8's expiry lists are now its status
 * filters): owner, admin, coordinator (certificates:issue). Filters, sorting and paging happen
 * in PostgreSQL (app.certificate_register), which checks the role and the organization again
 * and computes every state and day count with its own clock. Verification codes are never
 * shown. The filters are a plain GET form, so every view has its own shareable address.
 */
export default function CertificatesPage({
  params,
  searchParams,
}: PageProps<"/org/[slug]/certificates">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-10 sm:px-6">
      <Suspense fallback={<p className="text-zinc-500">Loading certificates…</p>}>
        <Certificates params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

const labelClass = "flex flex-col gap-1 text-xs font-medium text-zinc-600 dark:text-zinc-400";

async function Certificates({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.certificateRegister,
    `/org/${slug}/certificates`,
  );
  const { query, invalid } = parseRegisterQuery(await searchParams);
  const s = access.org.slug;
  let loaded;
  try {
    loaded = await Promise.all([
      getCertificateRegister(access, query, { summary: true }),
      listPrograms(access, "all"),
    ]);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
    return (
      <div className="flex flex-col gap-8">
        <OrgNav slug={s} name={access.org.name} role={access.role} current="certificates" />
        <ServiceUnavailable />
      </div>
    );
  }
  const [d, programs] = loaded;
  const summary = d.summary!;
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
  const filtered = hasRegisterFilters(query);
  const pages = Math.max(1, Math.ceil(d.total / query.pageSize));
  const invalidMessages = Object.values(invalid);

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="certificates" />

      <div>
        <h2 className="text-xl font-semibold">Certificate register</h2>
        <p className="text-sm text-zinc-500">
          {counts.all} issued · {summary.active} valid · {summary.within90} expiring within 90 days
          · {summary.expired} expired · {summary.revoked} revoked. Days are counted from now
          (24-hour days).
        </p>
      </div>

      {invalidMessages.length > 0 && (
        <div role="alert" className="text-sm text-amber-700 dark:text-amber-300">
          <p>Some filters were not valid and were ignored:</p>
          <ul className="list-disc pl-5">
            {invalidMessages.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}

      <nav aria-label="Certificate status" className="flex flex-wrap gap-2 text-sm">
        {REGISTER_STATUS_OPTIONS.map((o) => (
          <Link
            key={o.value}
            href={registerHref(s, query, { status: o.value, page: 1 })}
            aria-current={o.value === query.status ? "page" : undefined}
            className={`rounded-full border px-3 py-1 ${
              o.value === query.status
                ? "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900"
                : "border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
            }`}
          >
            {o.label} <span className="tabular-nums">({counts[o.value]})</span>
          </Link>
        ))}
      </nav>

      <Section title="Filters">
        <form
          method="get"
          action={`/org/${encodeURIComponent(s)}/certificates`}
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
        >
          <label className={labelClass}>
            Status
            <select name="status" defaultValue={query.status} className={inputClass}>
              {REGISTER_STATUS_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Program
            <select name="program" defaultValue={query.program ?? ""} className={inputClass}>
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
              className={inputClass}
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
              className={`${inputClass} font-mono`}
            />
          </label>
          <label className={labelClass}>
            Issued from
            <input
              name="issuedFrom"
              type="date"
              defaultValue={query.issuedFrom ?? ""}
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            Issued to
            <input
              name="issuedTo"
              type="date"
              defaultValue={query.issuedTo ?? ""}
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            Expires from
            <input
              name="expiresFrom"
              type="date"
              defaultValue={query.expiresFrom ?? ""}
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            Expires to
            <input
              name="expiresTo"
              type="date"
              defaultValue={query.expiresTo ?? ""}
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            Sort by
            <select name="sort" defaultValue={query.sort} className={inputClass}>
              {REGISTER_SORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
          <label className={labelClass}>
            Per page
            <select name="pageSize" defaultValue={String(query.pageSize)} className={inputClass}>
              {[25, 50, 100].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <div className="flex flex-wrap items-end gap-3 sm:col-span-2">
            <button
              type="submit"
              className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
            >
              Apply filters
            </button>
            {(filtered || query.sort !== "issued_desc" || invalidMessages.length > 0) && (
              <Link
                href={`/org/${encodeURIComponent(s)}/certificates`}
                className="text-sm underline"
              >
                Reset filters
              </Link>
            )}
          </div>
        </form>
        <p className="text-xs text-zinc-500">
          Dates are calendar days in UTC and include both ends. An expiry date filter leaves out
          certificates that never expire.
        </p>
      </Section>

      <Section title="Certificates">
        <p className="text-sm text-zinc-500" aria-live="polite">
          {registerRangeText(query.page, query.pageSize, d.items.length, d.total)}
        </p>
        {d.items.length === 0 ? (
          <p className="text-sm text-zinc-500">{registerEmptyText(query, filtered)}</p>
        ) : (
          <ul className={listClass}>
            {d.items.map((c) => {
              const remaining = remainingText(c);
              const download = certificateDownloadHref(s, c, "manager");
              const detail = `/org/${encodeURIComponent(s)}/certificates/${encodeURIComponent(c.id)}`;
              return (
                <li key={c.id} className="flex flex-col gap-1 p-3 text-sm">
                  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                    <span className="min-w-0">
                      <span className="font-medium break-words">{c.holderName || "(no name)"}</span>
                      <span className="block break-words text-zinc-600 dark:text-zinc-400">
                        {c.title} · {c.programName}
                      </span>
                    </span>
                    <StateBadge state={displayState(c)} />
                  </div>
                  <span className="font-mono text-xs break-all text-zinc-600 dark:text-zinc-400">
                    {c.number}
                  </span>
                  <span className="text-xs text-zinc-500">
                    Issued {formatDate(c.issuedAt)}
                    {remaining ? ` · ${remaining}` : ""}
                    {c.state === "revoked" && c.expiresAt
                      ? ` · Expiry date ${formatDate(c.expiresAt)}`
                      : ""}
                    {c.revokedAt ? ` · Revoked ${formatDate(c.revokedAt)}` : ""}
                  </span>
                  <span className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                    <Link href={detail} className="font-medium underline">
                      View certificate and history
                      <span className="sr-only"> for {c.number}</span>
                    </Link>
                    {download && (
                      // Plain <a>: the route handler redirects to a short-lived file link.
                      <a href={download} className="underline">
                        Download PDF<span className="sr-only"> of certificate {c.number}</span>
                      </a>
                    )}
                    {c.state !== "revoked" && (
                      <Link
                        href={`${detail}#revoke`}
                        className="text-red-700 underline dark:text-red-300"
                      >
                        Revoke…<span className="sr-only"> certificate {c.number}</span>
                      </Link>
                    )}
                    <Link
                      href={`/org/${encodeURIComponent(s)}/enrollments/${encodeURIComponent(c.enrollmentId)}/progress`}
                      className="underline"
                    >
                      Learner progress
                    </Link>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {(d.total > 0 || query.page > 1) && (
          <nav aria-label="Pages" className="flex flex-wrap items-center gap-4 text-sm">
            {query.page > 1 && (
              <Link href={registerHref(s, query, { page: query.page - 1 })} className="underline">
                ← Previous
              </Link>
            )}
            {d.total > 0 && (
              <span className="text-zinc-500">
                Page {query.page} of {pages}
              </span>
            )}
            {d.hasNext && (
              <Link href={registerHref(s, query, { page: query.page + 1 })} className="underline">
                Next →
              </Link>
            )}
          </nav>
        )}
      </Section>
    </div>
  );
}
