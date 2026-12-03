import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { listOrgCohorts } from "@/server/training/cohorts";
import {
  HOURS_AUDIT_ACTIONS,
  hoursAuditFilterSchema,
  listOrgHoursAudit,
  type HoursAuditFilters,
} from "@/server/training/hours-audit";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import {
  STAFF_ACTION_LABELS,
  describeStaffEvent,
  formatDateTime,
} from "../../_training/hours-audit-format";
import { Section, inputClass, listClass } from "../../_training/ui";

export const metadata = { title: "Hours audit" };

/**
 * Organization-wide hours audit log (Stage 10.7). Owners and admins only (audit:view; RLS on
 * audit_events allows exactly them, for the current organization only). Read only.
 */
export default function HoursAuditPage({
  params,
  searchParams,
}: PageProps<"/org/[slug]/audit/hours">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading audit log…</p>}>
        <HoursAudit params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function HoursAudit({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.hoursAudit,
    `/org/${slug}/audit/hours`,
  );
  const s = access.org.slug;
  const raw = await searchParams;
  const parsed = hoursAuditFilterSchema.safeParse({
    action: raw.action,
    cohortId: raw.cohortId,
    from: raw.from,
    to: raw.to,
    page: raw.page,
  });
  const cohorts = await listOrgCohorts(access);
  const result = parsed.success ? await listOrgHoursAudit(access, parsed.data) : null;
  const value = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string) : "");
  const base = `/org/${s}/audit/hours`;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="audit" />
      <div>
        <h2 className="text-xl font-semibold">Hours audit</h2>
        <p className="text-sm text-zinc-500">
          Every logged, edited, withdrawn, reviewed, reassigned and revoked hours entry in this
          organization, newest first. Times are UTC. Notes and reasons are never part of the audit
          log.
        </p>
      </div>

      <form method="get" className="flex flex-wrap items-end gap-3 text-sm">
        <label className="flex flex-col gap-1">
          <span className="font-medium">Action</span>
          <select name="action" defaultValue={value("action")} className={inputClass}>
            <option value="">All actions</option>
            {HOURS_AUDIT_ACTIONS.map((a) => (
              <option key={a} value={a}>
                {STAFF_ACTION_LABELS[a]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Cohort</span>
          <select name="cohortId" defaultValue={value("cohortId")} className={inputClass}>
            <option value="">All cohorts</option>
            {cohorts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">From</span>
          <input type="date" name="from" defaultValue={value("from")} className={inputClass} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">To</span>
          <input type="date" name="to" defaultValue={value("to")} className={inputClass} />
        </label>
        <button
          type="submit"
          className="rounded-md bg-zinc-900 px-3 py-2 text-white dark:bg-zinc-100 dark:text-zinc-900"
        >
          Filter
        </button>
        <Link href={base} className="py-2 underline">
          Clear
        </Link>
      </form>

      {!parsed.success ? (
        <div role="alert" className="text-sm text-red-700">
          <p className="font-medium">Some filters are not valid:</p>
          <ul className="list-disc pl-5">
            {parsed.error.issues.map((i) => (
              <li key={`${i.path.join(".")}:${i.message}`}>{i.message}</li>
            ))}
          </ul>
        </div>
      ) : (
        result && (
          <Section title={`Events (page ${result.page})`}>
            {result.events.length === 0 ? (
              <p className="text-sm text-zinc-500">No hours events match these filters.</p>
            ) : (
              <ul className={listClass}>
                {result.events.map((ev) => {
                  const summary = describeStaffEvent(ev.action, ev.details, result.reviewerNames);
                  return (
                    <li key={ev.id} className="flex flex-col gap-1 p-3 text-sm">
                      <p>
                        <span className="font-medium">{STAFF_ACTION_LABELS[ev.action]}</span>{" "}
                        <span className="text-zinc-500">
                          {formatDateTime(ev.at)} · by{" "}
                          {ev.actor ? ev.actor.name || "(former member)" : "(deleted account)"}
                        </span>
                      </p>
                      <p className="text-zinc-600 dark:text-zinc-400">
                        Learner: {ev.learner ? ev.learner.name || "(former member)" : "(unknown)"} ·
                        Cohort: {ev.cohort?.name ?? "(unknown)"}
                        {summary && ` · ${summary}`}
                      </p>
                      {ev.entryId && (
                        <Link
                          href={`/org/${s}/hours/${ev.entryId}/history`}
                          className="text-xs underline"
                        >
                          Entry history
                        </Link>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            <Pager base={base} filters={parsed.data} page={result.page} hasNext={result.hasNext} />
          </Section>
        )
      )}
    </div>
  );
}

function Pager({
  base,
  filters,
  page,
  hasNext,
}: {
  base: string;
  filters: HoursAuditFilters;
  page: number;
  hasNext: boolean;
}) {
  const href = (p: number) => {
    const q = new URLSearchParams();
    if (filters.action) q.set("action", filters.action);
    if (filters.cohortId) q.set("cohortId", filters.cohortId);
    if (filters.from) q.set("from", filters.from);
    if (filters.to) q.set("to", filters.to);
    if (p > 1) q.set("page", String(p));
    const qs = q.toString();
    return qs ? `${base}?${qs}` : base;
  };
  return (
    <nav aria-label="Pages" className="flex gap-4 text-sm">
      {page > 1 && (
        <Link href={href(page - 1)} className="underline">
          ← Newer
        </Link>
      )}
      {hasNext && (
        <Link href={href(page + 1)} className="underline">
          Older →
        </Link>
      )}
    </nav>
  );
}
