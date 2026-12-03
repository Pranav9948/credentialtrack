import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getMyEntryHistory } from "@/server/training/hours-audit";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { LEARNER_ACTION_LABELS, formatDateTime } from "../../_training/hours-audit-format";
import { HOUR_CATEGORY_LABELS } from "../../_training/hours-format";
import { Badge, Section, formatMinutes, listClass, orNotFound } from "../../_training/ui";

export const metadata = { title: "Entry history" };

/**
 * The status history of one of the learner's OWN entries (Stage 10.7). Learners only
 * (records:view-own); app.my_hours_entry_history returns status events only - no reviewer
 * details, no staff information.
 */
export default function MyEntryHistoryPage({
  params,
}: PageProps<"/org/[slug]/my-hours/[entryId]">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading history…</p>}>
        <MyEntryHistory params={params} />
      </Suspense>
    </main>
  );
}

async function MyEntryHistory({ params }: { params: Promise<{ slug: string; entryId: string }> }) {
  const { slug, entryId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myHoursHistory,
    `/org/${slug}/my-hours/${entryId}`,
  );
  const h = await orNotFound(getMyEntryHistory(access, entryId));
  const s = access.org.slug;
  const e = h.entry;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="my-hours" />

      <div>
        <Link href={`/org/${s}/my-hours`} className="text-sm text-zinc-500 hover:underline">
          ← My approved hours
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          {e.activityDate} · {formatMinutes(e.minutes)} <Badge>{e.status}</Badge>
        </h2>
        <p className="text-sm text-zinc-500">{HOUR_CATEGORY_LABELS[e.category]}</p>
        <p className="text-sm whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
          {e.description}
        </p>
      </div>

      <Section title="History">
        {h.events.length === 0 ? (
          <p className="text-sm text-zinc-500">No recorded history for this entry.</p>
        ) : (
          <ol className={listClass}>
            {h.events.map((ev) => (
              <li key={ev.id} className="p-3 text-sm">
                <span className="font-medium">{LEARNER_ACTION_LABELS[ev.action]}</span>{" "}
                <span className="text-zinc-500">{formatDateTime(ev.at)}</span>
              </li>
            ))}
          </ol>
        )}
      </Section>
    </div>
  );
}
