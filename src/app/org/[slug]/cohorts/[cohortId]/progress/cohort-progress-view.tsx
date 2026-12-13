import Link from "next/link";
import type { ReactNode } from "react";
import { TrainingStatusBadge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { CohortProgress, RequirementInfo } from "@/server/training/progress";
import { Breadcrumb, Panel } from "../../../_training/detail-ui";
import {
  metLabel,
  progressLabel,
  requirementLabel,
  requirementStatus,
} from "../../../_training/progress-format";
import { LearnerProgressTable, type LearnerRow } from "./learner-progress-table";

/**
 * Presentational part of the cohort progress page. page.tsx checks the permission, loads the
 * progress (getCohortProgress) and renders the live summary panel; this only lays it out.
 * Every number and label comes from the progress calculator and the existing formatters.
 */

const KIND_LABEL: Record<RequirementInfo["kind"], string> = {
  // Training hours were removed (old hours requirements are archived and never listed).
  min_hours: "Old hours",
  category_hours: "Old hours",
  course: "Course",
  module: "Module",
  pass_assessment: "Assessment",
  minimum_programme_duration: "Duration",
};

/** Same grouping as before: active learners first, then completed, then withdrawn. */
const STATUS_ORDER = { active: 0, completed: 1, withdrawn: 2 } as const;

export function CohortProgressView({
  slug: s,
  orgName,
  role,
  progress: p,
  summary,
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  progress: CohortProgress;
  /** The live summary panel (rendered by page.tsx). */
  summary: ReactNode;
}) {
  const { cohort, requirements } = p;
  const cohortHref = `/org/${s}/cohorts/${cohort.id}`;
  const programHref = `/org/${s}/programs/${cohort.programId}`;

  const rows: LearnerRow[] = [...p.learners]
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status])
    .map((l) => ({
      id: l.enrollmentId,
      name: l.learner ? l.learner.name || "(no name)" : "(former member)",
      email: l.learner?.email ?? null,
      status: l.status,
      href: `/org/${s}/enrollments/${l.enrollmentId}/progress`,
      percent: l.progress?.applicable ? (l.progress.percent ?? 0) : null,
      complete: Boolean(l.progress?.complete),
      progressLabel: progressLabel(l.progress),
      metLabel: metLabel(l.progress),
      requirements: requirements.map((r) => {
        const item = l.progress?.items.find((i) => i.requirementId === r.id);
        return {
          id: r.id,
          label: requirementLabel(r),
          met: Boolean(item?.met),
          status: requirementStatus(r, item),
        };
      }),
    }));

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={orgName} role={role} current="cohorts" />

      {/* Header */}
      <div className="flex flex-col gap-4">
        <Breadcrumb
          items={[
            { href: `/org/${s}/dashboard`, label: orgName },
            { href: `/org/${s}/cohorts`, label: "Cohorts" },
            { href: cohortHref, label: cohort.name },
          ]}
          current="Progress"
        />
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl min-w-0">
            <p className="text-sm font-medium text-brand-700 dark:text-brand-300">
              Cohort progress
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
              <h2 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)]">
                {cohort.name}
              </h2>
              <TrainingStatusBadge status={cohort.status} />
            </div>
            <p className="mt-1.5 text-sm text-[var(--ui-text-muted)] tabular-nums">
              <span className="sr-only">Dates: </span>
              {cohort.startDate} → {cohort.endDate}
            </p>
            <p className="mt-1 text-xs text-[var(--ui-text-subtle)]">
              As of {p.asOf.toISOString().slice(0, 16).replace("T", " ")} UTC · progress only, not a
              credential decision
            </p>
          </div>
          <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
            <Link href={cohortHref} className="ui-btn ui-btn-secondary min-h-10 text-sm">
              <span aria-hidden="true">←</span> Back to cohort
            </Link>
            <Link href={programHref} className="ui-btn ui-btn-ghost min-h-10 text-sm">
              View program
            </Link>
          </div>
        </div>
      </div>

      {/* Summary (live) */}
      <section aria-labelledby="summary-title" className="flex flex-col gap-3">
        <h3 id="summary-title" className="font-semibold text-[var(--ui-text)]">
          Summary
        </h3>
        {summary}
        {!p.summary.requirementsConfigured && (
          <div
            role="note"
            className="rounded-card border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-100"
          >
            No requirements configured. Add credential requirements on the{" "}
            <Link href={programHref} className="font-medium underline underline-offset-4">
              program page
            </Link>{" "}
            to track progress.
          </div>
        )}
      </section>

      {/* Learners */}
      <Panel
        id="learners"
        title="Learners"
        count={rows.length}
        description="Learner rows show the data from when this page loaded. Reload the page for the latest."
      >
        <LearnerProgressTable rows={rows} />
      </Panel>

      {/* Requirements */}
      {requirements.length > 0 && (
        <Panel
          id="requirements"
          title="Requirements"
          count={requirements.length}
          description="What each learner must meet. Progress is the share of these requirements met."
        >
          <ul className="grid divide-y divide-[var(--ui-border)] md:grid-cols-2 md:divide-y-0">
            {requirements.map((r) => (
              <li
                key={r.id}
                className="flex items-start gap-3 px-5 py-3 text-sm md:border-b md:border-[var(--ui-border)]"
              >
                <span className="mt-0.5 shrink-0 rounded-md bg-[var(--ui-surface-muted)] px-2 py-0.5 text-xs font-medium text-[var(--ui-text-muted)] ring-1 ring-[var(--ui-border)]">
                  {KIND_LABEL[r.kind]}
                </span>
                <span className="min-w-0 break-words text-[var(--ui-text)]">
                  {requirementLabel(r)}
                </span>
              </li>
            ))}
          </ul>
          <p className="border-t border-[var(--ui-border)] px-5 py-3 text-xs text-[var(--ui-text-muted)]">
            Requirements are managed on the{" "}
            <Link href={programHref} className="font-medium text-[var(--ui-text)] underline">
              program page
            </Link>
            .
          </p>
        </Panel>
      )}
    </div>
  );
}
