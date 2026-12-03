import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getEntryHistory } from "@/server/training/hours-audit";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import {
  STAFF_ACTION_LABELS,
  describeStaffEvent,
  formatDateTime,
} from "../../../_training/hours-audit-format";
import { HOUR_CATEGORY_LABELS } from "../../../_training/hours-format";
import { Badge, Section, formatMinutes, listClass, orNotFound } from "../../../_training/ui";

export const metadata = { title: "Hours history" };

/**
 * One hour entry's audit history (Stage 10.7). Staff only (enrollments:view); the events come
 * from app.hours_entry_history, which checks the same rule in the database. Read only.
 */
export default function HoursHistoryPage({
  params,
}: PageProps<"/org/[slug]/hours/[entryId]/history">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading history…</p>}>
        <HoursHistory params={params} />
      </Suspense>
    </main>
  );
}

async function HoursHistory({ params }: { params: Promise<{ slug: string; entryId: string }> }) {
  const { slug, entryId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.hoursHistory,
    `/org/${slug}/hours/${entryId}/history`,
  );
  const h = await orNotFound(getEntryHistory(access, entryId));
  const s = access.org.slug;
  const e = h.entry;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="cohorts" />

      <div>
        <Link
          href={`/org/${s}/enrollments/${e.enrollmentId}/hours`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← Approved hours ledger
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          Hours history: {e.learner ? e.learner.name || "(no name)" : "(former member)"}{" "}
          <Badge>{e.status}</Badge>
        </h2>
        <p className="text-sm text-zinc-500">
          {e.activityDate} · {formatMinutes(e.minutes)} · {HOUR_CATEGORY_LABELS[e.category]}
        </p>
      </div>

      <Section title="Timeline">
        {h.events.length === 0 ? (
          <p className="text-sm text-zinc-500">No recorded events for this entry.</p>
        ) : (
          <ol className={listClass}>
            {h.events.map((ev) => {
              const summary = describeStaffEvent(ev.action, ev.details, h.reviewerNames);
              return (
                <li key={ev.id} className="flex flex-col gap-1 p-3 text-sm">
                  <p>
                    <span className="font-medium">{STAFF_ACTION_LABELS[ev.action]}</span>{" "}
                    <span className="text-zinc-500">
                      {formatDateTime(ev.at)} · by{" "}
                      {ev.actor ? ev.actor.name || "(former member)" : "(deleted account)"}
                    </span>
                  </p>
                  {summary && <p className="text-zinc-600 dark:text-zinc-400">{summary}</p>}
                </li>
              );
            })}
          </ol>
        )}
        <p className="text-xs text-zinc-500">
          Notes, rejection reasons and revocation reasons are kept on the entry, never in the audit
          log.
        </p>
      </Section>
    </div>
  );
}
