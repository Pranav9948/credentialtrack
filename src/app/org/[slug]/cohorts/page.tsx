import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { COHORT_STATUSES } from "@/server/db/schema";
import { listOrgCohorts, orgCohortFilterSchema } from "@/server/training/cohorts";
import { listPrograms } from "@/server/training/programs";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { Badge, Section, inputClass } from "../_training/ui";

export const metadata = { title: "Cohorts" };

/** All cohorts of the organization (Stage 8.5). Staff only (cohorts:view). */
export default function CohortsPage({ params, searchParams }: PageProps<"/org/[slug]/cohorts">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading cohorts…</p>}>
        <Cohorts params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Cohorts({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.cohorts,
    `/org/${slug}/cohorts`,
  );
  const raw = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;
  // From the URL: anything invalid falls back to "all" (the schema never throws here).
  const filter = orgCohortFilterSchema.parse({
    status: one(raw.status),
    programId: one(raw.program),
  });
  const [cohorts, programs] = await Promise.all([
    listOrgCohorts(access, filter),
    listPrograms(access, "all"),
  ]);
  const s = access.org.slug;
  const filtered = filter.status !== "all" || filter.programId !== undefined;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="cohorts" />

      <Section title="Cohorts">
        <form method="get" className="flex flex-wrap items-end gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="font-medium">Status</span>
            <select name="status" defaultValue={filter.status} className={inputClass}>
              <option value="all">All statuses</option>
              {COHORT_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {st.charAt(0).toUpperCase() + st.slice(1)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-medium">Program</span>
            <select name="program" defaultValue={filter.programId ?? ""} className={inputClass}>
              <option value="">All programs</option>
              {programs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.status === "archived" ? " (archived)" : ""}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="rounded-md border border-zinc-300 px-3 py-1.5 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
          >
            Filter
          </button>
          {filtered && (
            <Link href={`/org/${s}/cohorts`} className="py-1.5 text-zinc-500 hover:underline">
              Clear filters
            </Link>
          )}
        </form>

        {cohorts.length === 0 ? (
          <p className="text-sm text-zinc-500">
            {filtered ? (
              "No cohorts match these filters."
            ) : (
              <>
                No cohorts yet. Create one on a{" "}
                <Link href={`/org/${s}/programs`} className="underline">
                  program page
                </Link>
                .
              </>
            )}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-zinc-500">
                <tr>
                  <th className="py-2 pr-4 font-medium">Cohort</th>
                  <th className="py-2 pr-4 font-medium">Program</th>
                  <th className="py-2 pr-4 font-medium">Dates</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 pr-4 text-right font-medium">Active learners</th>
                  <th className="py-2 text-right font-medium">Trainers</th>
                </tr>
              </thead>
              <tbody>
                {cohorts.map((c) => (
                  <tr key={c.id} className="border-t border-zinc-200 dark:border-zinc-800">
                    <td className="py-2 pr-4">
                      <Link
                        href={`/org/${s}/cohorts/${c.id}`}
                        className="font-medium hover:underline"
                      >
                        {c.name}
                      </Link>
                    </td>
                    <td className="py-2 pr-4">
                      <Link href={`/org/${s}/programs/${c.program.id}`} className="hover:underline">
                        {c.program.name}
                      </Link>
                      {c.program.status === "archived" && (
                        <span className="ml-1 text-xs text-zinc-500">(archived)</span>
                      )}
                    </td>
                    <td className="py-2 pr-4 whitespace-nowrap text-zinc-600 dark:text-zinc-400">
                      {c.startDate} → {c.endDate}
                    </td>
                    <td className="py-2 pr-4">
                      <Badge>{c.status}</Badge>
                    </td>
                    <td className="py-2 pr-4 text-right tabular-nums">{c.activeLearners}</td>
                    <td className="py-2 text-right tabular-nums">{c.trainers}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  );
}
