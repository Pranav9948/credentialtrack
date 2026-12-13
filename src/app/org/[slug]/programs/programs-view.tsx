import Link from "next/link";
import { TrainingStatusBadge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import { OrgSectionIcon } from "@/components/org-section-icons";
import type { MemberRole } from "@/server/authz/permissions";
import type { AssessorOption, Program } from "@/server/training/programs";
import type { MyTrainerCohort } from "@/server/training/trainers";
import { ActionForm } from "../_training/action-form";
import type { TrainingFormState } from "../_training/actions";

const labelClass = "text-sm font-medium text-[var(--ui-text)]";
const optionalClass = "font-normal text-[var(--ui-text-subtle)]";

/** Presentational part of /org/[slug]/programs (permission checks and loading stay in page.tsx). */
export function ProgramsView({
  slug,
  name,
  role,
  programs,
  myCohorts,
  assessors = [],
  createAction,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  programs: Program[];
  myCohorts: MyTrainerCohort[];
  /** Stage 13.1: active assessors, offered as the new program's assessor. */
  assessors?: AssessorOption[];
  /** Bound createProgramAction - only passed when the role has programs:manage. */
  createAction?: (prev: TrainingFormState, formData: FormData) => Promise<TrainingFormState>;
}) {
  const base = `/org/${slug}`;
  const archived = programs.filter((p) => p.status === "archived").length;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={slug} name={name} role={role} current="programs" />

      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">Programs</h2>
          <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
            {programs.length === 0
              ? "Training programs of this organization."
              : `${programs.length} ${programs.length === 1 ? "program" : "programs"}` +
                (archived > 0 ? ` · ${archived} archived` : "")}
          </p>
        </div>
        {createAction && (
          <a href="#new-program" className="ui-btn ui-btn-primary self-start sm:self-auto">
            <span aria-hidden="true" className="text-lg leading-none">
              +
            </span>
            Create program
          </a>
        )}
      </div>

      {myCohorts.length > 0 && (
        <section aria-labelledby="my-cohorts-title" className="flex flex-col gap-3">
          <h3
            id="my-cohorts-title"
            className="text-xs font-semibold tracking-wider text-[var(--ui-text-subtle)] uppercase"
          >
            My cohorts (trainer)
          </h3>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {myCohorts.map((m) => (
              <li key={m.assignmentId} className="ui-card flex flex-col gap-3 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <Link
                      href={`${base}/cohorts/${m.cohort.id}`}
                      className="font-semibold break-words text-[var(--ui-text)] hover:underline"
                    >
                      {m.cohort.name}
                    </Link>
                    <p className="text-sm break-words text-[var(--ui-text-muted)]">
                      {m.program.name}
                    </p>
                  </div>
                  <TrainingStatusBadge status={m.cohort.status} />
                </div>
                <p className="text-xs text-[var(--ui-text-subtle)] tabular-nums">
                  {m.cohort.startDate} → {m.cohort.endDate}
                </p>
                <Link
                  href={`${base}/cohorts/${m.cohort.id}/progress`}
                  className="ui-btn ui-btn-secondary mt-auto min-h-9 self-start px-3 text-sm"
                >
                  View progress
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div
        className={`grid items-start gap-6 ${createAction ? "lg:grid-cols-[minmax(0,1fr)_22rem]" : ""}`}
      >
        <section aria-label="Program list">
          {programs.length === 0 ? (
            <div className="ui-card flex flex-col items-center gap-3 border-dashed px-6 py-14 text-center">
              <span
                aria-hidden="true"
                className="flex size-12 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
              >
                <OrgSectionIcon name="programs" className="size-6" />
              </span>
              <p className="font-medium text-[var(--ui-text)]">No programs yet.</p>
              <p className="max-w-sm text-sm text-[var(--ui-text-muted)]">
                {createAction
                  ? "Create the first program with the form. Cohorts and enrollments are added on the program's page."
                  : "Programs created by your organization's staff will appear here."}
              </p>
            </div>
          ) : (
            <ul className="ui-card divide-y divide-[var(--ui-border)] overflow-hidden">
              {programs.map((p) => (
                <li key={p.id} className="relative">
                  <div className="flex flex-col gap-2 p-4 transition-colors hover:bg-[var(--ui-surface-muted)] sm:flex-row sm:items-start sm:justify-between sm:gap-6 sm:p-5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`${base}/programs/${p.id}`}
                          // The ::after overlay makes the whole row clickable with one link.
                          className="font-semibold break-words text-[var(--ui-text)] after:absolute after:inset-0 hover:underline focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-[var(--ui-focus)]"
                        >
                          {p.name}
                        </Link>
                        {p.code && (
                          <span className="rounded bg-[var(--ui-surface-muted)] px-1.5 py-0.5 font-mono text-xs text-[var(--ui-text-muted)] ring-1 ring-[var(--ui-border)]">
                            {p.code}
                          </span>
                        )}
                      </div>
                      {p.description && (
                        <p className="mt-1 line-clamp-2 text-sm text-[var(--ui-text-muted)]">
                          {p.description}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-3">
                      <TrainingStatusBadge status={p.status} />
                      <span
                        aria-hidden="true"
                        className="hidden text-[var(--ui-text-subtle)] sm:inline"
                      >
                        →
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {createAction && (
          <section
            id="new-program"
            aria-labelledby="new-program-title"
            className="ui-card scroll-mt-24 lg:sticky lg:top-24"
          >
            <div className="border-b border-[var(--ui-border)] px-5 py-4">
              <h3 id="new-program-title" className="font-semibold text-[var(--ui-text)]">
                New program
              </h3>
              <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
                You can add cohorts after it is created.
              </p>
            </div>
            <ActionForm
              action={createAction}
              submitLabel="Create program"
              variant="brand"
              feedback="panel"
              className="flex flex-col gap-4 p-5"
            >
              <div className="flex flex-col gap-1.5">
                <label htmlFor="program-name" className={labelClass}>
                  Name
                </label>
                <input
                  id="program-name"
                  name="name"
                  required
                  maxLength={200}
                  className="ui-input"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="program-code" className={labelClass}>
                  Code <span className={optionalClass}>(optional)</span>
                </label>
                <input
                  id="program-code"
                  name="code"
                  maxLength={50}
                  autoCapitalize="characters"
                  spellCheck={false}
                  className="ui-input font-mono"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="program-description" className={labelClass}>
                  Description <span className={optionalClass}>(optional)</span>
                </label>
                <textarea
                  id="program-description"
                  name="description"
                  maxLength={2000}
                  rows={3}
                  className="ui-input min-h-24 py-2"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="program-assessor" className={labelClass}>
                  Assessor <span className={optionalClass}>(optional)</span>
                </label>
                <select
                  id="program-assessor"
                  name="assessorUserId"
                  defaultValue=""
                  className="ui-input"
                  aria-describedby="program-assessor-hint"
                >
                  <option value="">No assessor yet</option>
                  {assessors.map((a) => (
                    <option key={a.userId} value={a.userId}>
                      {a.name}
                      {a.email ? ` (${a.email})` : ""}
                    </option>
                  ))}
                </select>
                <p id="program-assessor-hint" className="text-xs text-[var(--ui-text-subtle)]">
                  {assessors.length === 0
                    ? "No assessors in this organization yet. Invite one with the Assessor role, then choose them on the program page."
                    : "Gets a notification when a learner of this program asks for an assessment, and writes and marks it."}
                </p>
              </div>
            </ActionForm>
          </section>
        )}
      </div>
    </div>
  );
}
