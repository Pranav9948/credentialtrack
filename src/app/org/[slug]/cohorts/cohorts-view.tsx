import Link from "next/link";
import { TrainingStatusBadge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import { OrgSectionIcon } from "@/components/org-section-icons";
import type { MemberRole } from "@/server/authz/permissions";
import { COHORT_STATUSES } from "@/server/db/schema";
import type { OrgCohortFilter, OrgCohortListItem } from "@/server/training/cohorts";
import type { Program } from "@/server/training/programs";

const filterLabel = "text-xs font-medium text-[var(--ui-text-subtle)]";

/** Presentational part of /org/[slug]/cohorts (permission check and loading stay in page.tsx). */
export function CohortsView({
  slug,
  name,
  role,
  cohorts,
  programs,
  filter,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  cohorts: OrgCohortListItem[];
  programs: Program[];
  filter: OrgCohortFilter;
}) {
  const s = slug;
  const filtered = filter.status !== "all" || filter.programId !== undefined;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={name} role={role} current="cohorts" />

      <div>
        <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">Cohorts</h2>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          All cohorts of the organization, newest start date first. New cohorts are created on a{" "}
          <Link
            href={`/org/${s}/programs`}
            className="font-medium text-brand-700 hover:underline dark:text-brand-300"
          >
            program page
          </Link>
          .
        </p>
      </div>

      <section aria-labelledby="cohorts-title" className="flex flex-col gap-4">
        <h3 id="cohorts-title" className="sr-only">
          Cohort list
        </h3>
        {/* Plain GET form: the filters live in the address, so they can be bookmarked. */}
        <form
          method="get"
          role="search"
          aria-label="Filter cohorts"
          className="ui-card flex flex-col gap-3 p-4 sm:flex-row sm:flex-wrap sm:items-end"
        >
          <label className="flex flex-col gap-1.5 sm:w-48">
            <span className={filterLabel}>Status</span>
            <select name="status" defaultValue={filter.status} className="ui-input">
              <option value="all">All statuses</option>
              {COHORT_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {st.charAt(0).toUpperCase() + st.slice(1)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1.5 sm:w-72">
            <span className={filterLabel}>Program</span>
            <select name="program" defaultValue={filter.programId ?? ""} className="ui-input">
              <option value="">All programs</option>
              {programs.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.status === "archived" ? " (archived)" : ""}
                </option>
              ))}
            </select>
          </label>
          <div className="flex items-center gap-2">
            <button type="submit" className="ui-btn ui-btn-primary flex-1 sm:flex-none">
              Filter
            </button>
            {filtered && (
              <Link href={`/org/${s}/cohorts`} className="ui-btn ui-btn-ghost text-sm">
                Clear filters
              </Link>
            )}
          </div>
        </form>

        <p className="text-sm text-[var(--ui-text-subtle)]" aria-live="polite">
          {cohorts.length} {cohorts.length === 1 ? "cohort" : "cohorts"}
          {filtered ? " match these filters" : ""}
        </p>

        {cohorts.length === 0 ? (
          <div className="ui-card flex flex-col items-center gap-3 border-dashed px-6 py-14 text-center">
            <span
              aria-hidden="true"
              className="flex size-12 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
            >
              <OrgSectionIcon name="cohorts" className="size-6" />
            </span>
            {filtered ? (
              <>
                <p className="font-medium text-[var(--ui-text)]">No cohorts match these filters.</p>
                <Link href={`/org/${s}/cohorts`} className="ui-btn ui-btn-secondary text-sm">
                  Clear filters
                </Link>
              </>
            ) : (
              <>
                <p className="font-medium text-[var(--ui-text)]">No cohorts yet.</p>
                <p className="max-w-sm text-sm text-[var(--ui-text-muted)]">
                  Create one on a{" "}
                  <Link
                    href={`/org/${s}/programs`}
                    className="font-medium text-brand-700 underline dark:text-brand-300"
                  >
                    program page
                  </Link>
                  .
                </p>
              </>
            )}
          </div>
        ) : (
          <div className="ui-card overflow-hidden">
            <table className="w-full border-collapse text-left text-sm">
              <thead className="hidden border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-xs tracking-wide text-[var(--ui-text-subtle)] uppercase lg:table-header-group">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Cohort
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Program
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Dates
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="px-5 py-3 text-right font-medium whitespace-nowrap">
                    Active learners
                  </th>
                  <th scope="col" className="px-5 py-3 text-right font-medium">
                    Trainers
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ui-border)]">
                {cohorts.map((c) => (
                  <tr
                    key={c.id}
                    className="grid grid-cols-2 gap-x-4 gap-y-2 p-4 sm:grid-cols-4 sm:p-5 lg:table-row lg:p-0 lg:hover:bg-[var(--ui-surface-muted)]"
                  >
                    <td className="col-span-1 col-start-1 row-start-1 sm:col-span-3 lg:px-5 lg:py-4">
                      <Link
                        href={`/org/${s}/cohorts/${c.id}`}
                        className="font-semibold break-words text-[var(--ui-text)] hover:underline"
                      >
                        {c.name}
                      </Link>
                      {/* Phones/tablets: program under the name; desktop: its own column. */}
                      <p className="mt-0.5 text-[var(--ui-text-muted)] lg:hidden">
                        <ProgramLink slug={s} program={c.program} />
                      </p>
                    </td>
                    <td className="hidden lg:table-cell lg:px-5 lg:py-4">
                      <ProgramLink slug={s} program={c.program} />
                    </td>
                    <td className="col-span-2 row-start-2 text-[var(--ui-text-muted)] tabular-nums sm:col-span-3 lg:px-5 lg:py-4 lg:whitespace-nowrap">
                      <span className="sr-only lg:hidden">Dates: </span>
                      {c.startDate} → {c.endDate}
                    </td>
                    <td className="col-start-2 row-start-1 justify-self-end sm:col-start-4 lg:px-5 lg:py-4">
                      <TrainingStatusBadge status={c.status} />
                    </td>
                    <td className="row-start-3 tabular-nums lg:px-5 lg:py-4 lg:text-right">
                      <span className="text-xs text-[var(--ui-text-subtle)] lg:hidden">
                        Active learners{" "}
                      </span>
                      <span className="font-medium text-[var(--ui-text)]">{c.activeLearners}</span>
                    </td>
                    <td className="row-start-3 tabular-nums lg:px-5 lg:py-4 lg:text-right">
                      <span className="text-xs text-[var(--ui-text-subtle)] lg:hidden">
                        Trainers{" "}
                      </span>
                      <span className="font-medium text-[var(--ui-text)]">{c.trainers}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function ProgramLink({ slug, program }: { slug: string; program: OrgCohortListItem["program"] }) {
  return (
    <>
      <Link href={`/org/${slug}/programs/${program.id}`} className="hover:underline">
        {program.name}
      </Link>
      {program.status === "archived" && (
        <span className="ml-1 text-xs text-[var(--ui-text-subtle)]">(archived)</span>
      )}
    </>
  );
}
