import { Badge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { MyEnrollment } from "@/server/training/enrollments";
import type { ProgramGroup } from "@/server/training/material-progress";
import { Breadcrumb, EmptyState } from "../../../_training/detail-ui";
import {
  CourseSection,
  HowCompletionWorks,
  PercentText,
  ProgressBar,
  nextMaterial,
} from "../../materials-ui";

/**
 * Stage 12.11: one program's course materials, course by course, in order. Display only: the
 * data comes from app.my_materials (the caller's own visible materials and progress).
 */

const ENROLLMENT_TONE = { active: "success", completed: "info", withdrawn: "neutral" } as const;
const ENROLLMENT_TEXT = { active: "Active", completed: "Completed", withdrawn: "Withdrawn" };

export function ProgramMaterialsView({
  slug: s,
  orgName,
  role,
  programName,
  program,
  enrollments,
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  programName: string;
  /** null: the program has no materials this learner can open yet. */
  program: ProgramGroup | null;
  enrollments: MyEnrollment[];
}) {
  const next = program ? nextMaterial(program.items) : null;
  const nextCourseIndex = next
    ? program!.courses.findIndex((c) => c.courseId === next.courseId)
    : -1;
  const allDone = program !== null && program.progress.completed === program.progress.total;

  return (
    <div className="flex flex-col gap-6">
      <OrgNav slug={s} name={orgName} role={role} current="my-training" />

      <Breadcrumb
        items={[{ href: `/org/${s}/my-training`, label: "My training" }]}
        current={programName}
      />

      {/* Program header with overall progress */}
      <section aria-labelledby="program-title" className="ui-card flex flex-col gap-4 p-5 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-medium tracking-wide text-[var(--ui-text-subtle)] uppercase">
              Program
            </p>
            <h2
              id="program-title"
              className="mt-0.5 text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)]"
            >
              {programName}
            </h2>
            {enrollments.length > 0 && (
              <ul className="mt-2 flex flex-wrap gap-2" aria-label="Your cohorts">
                {enrollments.map((e) => (
                  <li
                    key={e.id}
                    className="flex items-center gap-1.5 text-sm text-[var(--ui-text-muted)]"
                  >
                    {e.cohort?.name ?? "Cohort"}
                    <Badge tone={ENROLLMENT_TONE[e.status]}>{ENROLLMENT_TEXT[e.status]}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {program && (
            <p className="shrink-0 text-3xl sm:text-right">
              <PercentText progress={program.progress} />
              <span className="block text-xs font-normal text-[var(--ui-text-subtle)]">
                complete
              </span>
            </p>
          )}
        </div>

        {program && (
          <>
            <ProgressBar progress={program.progress} label={`${programName} progress`} />
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-sm text-[var(--ui-text-muted)]">
                <span className="font-medium text-[var(--ui-text)] tabular-nums">
                  {program.progress.completed} of {program.progress.total}
                </span>{" "}
                materials completed · {program.courses.length}{" "}
                {program.courses.length === 1 ? "course" : "courses"}
              </p>
              {next ? (
                <a
                  href={`#material-${next.id}`}
                  title={next.title}
                  className="ui-btn ui-btn-primary min-h-10 max-w-full min-w-0 self-start text-sm sm:max-w-md sm:self-auto"
                >
                  <span className="truncate">
                    {program.progress.completed === 0 ? "Start" : "Continue"}: {next.title}
                  </span>
                </a>
              ) : (
                allDone && (
                  <p className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
                    You have completed every material in this program.
                  </p>
                )
              )}
            </div>
          </>
        )}
      </section>

      {program ? (
        <>
          <HowCompletionWorks slug={s} />
          <section aria-label="Courses" className="flex flex-col gap-4">
            {program.courses.map((course, i) => (
              <CourseSection
                key={course.courseId}
                slug={s}
                course={course}
                number={i + 1}
                nextId={next?.id ?? null}
                // Open the course the learner is working on (or the first one when all are done).
                open={nextCourseIndex === -1 ? i === 0 : i === nextCourseIndex}
              />
            ))}
          </section>
        </>
      ) : (
        <div className="ui-card">
          <EmptyState icon="my-report" title="No materials yet">
            Your trainers have not added any materials to this program yet. They appear here as soon
            as they do.
          </EmptyState>
        </div>
      )}
    </div>
  );
}
