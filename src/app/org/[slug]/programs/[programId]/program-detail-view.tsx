import Link from "next/link";
import type { ReactNode } from "react";
import { TrainingStatusBadge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { getProgramPageData } from "@/server/training/views";
import { ActionForm, MoveButtons } from "../../_training/action-form";
import {
  addCourseRequirementAction,
  addModuleRequirementAction,
  createCourseAction,
  moveCourseAction,
  removeRequirementAction,
  addTrainerAssessmentRequirementAction,
  setProgramAssessorAction,
  setProgramStatusAction,
  updateCertificateSettingsAction,
} from "../../_training/actions";
import {
  Breadcrumb,
  EmptyState,
  InfoRow,
  NotSet,
  Panel,
  PanelFooter,
  StatTile,
} from "../../_training/detail-ui";
import { Field, formatDate } from "../../_training/ui";
import { CreateCohortForm, EditProgramForm } from "./program-forms";

/**
 * Presentational part of /org/[slug]/programs/[programId]. The permission check and all data
 * loading stay in page.tsx; every form calls the same Server Action as before, and the server
 * checks permissions again for each one.
 */

type ProgramPageData = Awaited<ReturnType<typeof getProgramPageData>>;
type Requirement = ProgramPageData["requirements"][number];

const selectLabel = "flex min-w-0 flex-col gap-1.5 text-sm font-medium text-[var(--ui-text)]";
/** Field row + button side by side from sm up; the result message spans the whole row. */
const inlineForm =
  "grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end sm:[&>[role=status]]:col-span-2";

export function ProgramDetailView({
  slug: s,
  orgName,
  role,
  data,
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  data: ProgramPageData;
}) {
  const {
    program,
    cohorts,
    courses,
    requirements,
    requirementOptions,
    assessors,
    canManageProgram,
    canManageCohorts,
  } = data;
  const archived = program.status === "archived";
  const assessor = assessors.find((a) => a.userId === program.assessorUserId) ?? null;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={orgName} role={role} current="programs" />

      {/* Header */}
      <div className="flex flex-col gap-4">
        <Breadcrumb
          items={[
            { href: `/org/${s}/dashboard`, label: orgName },
            { href: `/org/${s}/programs`, label: "Programs" },
          ]}
          current={program.name}
        />

        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <h2 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)]">
                {program.name}
              </h2>
              <TrainingStatusBadge status={program.status} />
            </div>
            {program.code && (
              <p className="mt-1.5">
                <span className="sr-only">Program code: </span>
                <code className="rounded-md bg-[var(--ui-surface-muted)] px-2 py-0.5 font-mono text-xs text-[var(--ui-text-muted)] ring-1 ring-[var(--ui-border)]">
                  {program.code}
                </code>
              </p>
            )}
            {program.description ? (
              <p className="mt-3 text-sm leading-6 break-words whitespace-pre-line text-[var(--ui-text-muted)]">
                {program.description}
              </p>
            ) : (
              <p className="mt-3 text-sm text-[var(--ui-text-subtle)] italic">
                No description yet.
              </p>
            )}
          </div>
          {(canManageProgram || (canManageCohorts && !archived)) && (
            <div className="flex shrink-0 flex-col gap-2 sm:flex-row">
              {canManageCohorts && !archived && (
                <a href="#new-cohort" className="ui-btn ui-btn-primary min-h-10 text-sm">
                  Add cohort
                </a>
              )}
              {canManageProgram && (
                <a href="#edit-program" className="ui-btn ui-btn-secondary min-h-10 text-sm">
                  Edit program
                </a>
              )}
            </div>
          )}
        </div>

        {archived && (
          <div
            role="note"
            className="rounded-card border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-100"
          >
            <p className="font-medium">This program is archived.</p>
            <p className="mt-0.5">
              It accepts no new cohorts or enrollments until it is unarchived.
              {canManageProgram && " You can unarchive it under Program status."}
            </p>
          </div>
        )}

        <ul aria-label="Program summary" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <StatTile label="Cohorts" value={cohorts.length} />
          <StatTile label="Courses" value={courses.length} />
          <StatTile label="Credential requirements" value={requirements.length} />
        </ul>
      </div>

      <div className="grid items-start gap-8 lg:grid-cols-3">
        {/* Main column */}
        <div className="flex min-w-0 flex-col gap-8 lg:col-span-2">
          {/* Cohorts */}
          <Panel
            id="cohorts"
            title="Cohorts"
            count={cohorts.length}
            description="Groups of learners who take this program together between set dates."
          >
            {cohorts.length === 0 ? (
              <EmptyState icon="cohorts" title="No cohorts yet">
                {canManageCohorts && !archived
                  ? "Cohorts can be added to this program at any time. Create the first one below."
                  : "No cohorts have been added to this program yet."}
              </EmptyState>
            ) : (
              <table className="w-full border-collapse text-left text-sm">
                <caption className="sr-only">Cohorts of this program</caption>
                <thead className="hidden border-b border-[var(--ui-border)] bg-[var(--ui-surface-muted)] text-xs text-[var(--ui-text-subtle)] sm:table-header-group">
                  <tr>
                    <th scope="col" className="px-5 py-2.5 font-medium">
                      Cohort
                    </th>
                    <th scope="col" className="px-5 py-2.5 font-medium">
                      Dates
                    </th>
                    <th scope="col" className="px-5 py-2.5 font-medium">
                      Status
                    </th>
                    <th scope="col" className="px-5 py-2.5">
                      <span className="sr-only">Open</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--ui-border)]">
                  {cohorts.map((c) => (
                    <tr
                      key={c.id}
                      className="relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-5 py-4 hover:bg-[var(--ui-surface-muted)] sm:table-row sm:p-0"
                    >
                      <td className="min-w-0 sm:px-5 sm:py-3.5">
                        <Link
                          href={`/org/${s}/cohorts/${c.id}`}
                          className="font-medium break-words text-[var(--ui-text)] after:absolute after:inset-0 hover:underline"
                        >
                          {c.name}
                        </Link>
                      </td>
                      <td className="col-start-1 row-start-2 text-[var(--ui-text-muted)] tabular-nums sm:px-5 sm:py-3.5 sm:whitespace-nowrap">
                        <span className="sr-only">Dates: </span>
                        {c.startDate} → {c.endDate}
                      </td>
                      <td className="col-start-2 row-start-1 sm:px-5 sm:py-3.5">
                        <TrainingStatusBadge status={c.status} />
                      </td>
                      <td
                        aria-hidden="true"
                        className="hidden text-right text-[var(--ui-text-subtle)] sm:table-cell sm:px-5 sm:py-3.5"
                      >
                        →
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {canManageCohorts && !archived && (
              <div
                id="new-cohort"
                className="scroll-mt-24 border-t border-[var(--ui-border)] bg-[var(--ui-surface-muted)]/50 px-5 py-5"
              >
                <h4 className="mb-4 font-semibold text-[var(--ui-text)]">Add a cohort</h4>
                <CreateCohortForm slug={s} programId={program.id} />
              </div>
            )}
            {canManageCohorts && archived && (
              <p className="border-t border-[var(--ui-border)] px-5 py-4 text-sm text-[var(--ui-text-muted)]">
                Unarchive this program to add cohorts.
              </p>
            )}
          </Panel>

          {/* Courses */}
          <Panel
            id="courses"
            title="Courses"
            count={courses.length}
            description="In the order learners take them."
          >
            {courses.length === 0 ? (
              <EmptyState icon="programs" title="No courses yet">
                {canManageProgram && !archived
                  ? "Add the program's first course below."
                  : "No courses have been added to this program yet."}
              </EmptyState>
            ) : (
              <ol className="divide-y divide-[var(--ui-border)]">
                {courses.map((c, i) => (
                  <li
                    key={c.id}
                    className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5"
                  >
                    <span
                      aria-hidden="true"
                      className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-xs font-semibold text-[var(--ui-text-muted)] tabular-nums ring-1 ring-[var(--ui-border)]"
                    >
                      {i + 1}
                    </span>
                    <div className="min-w-0 flex-1 basis-48">
                      <Link
                        href={`/org/${s}/courses/${c.id}`}
                        className="font-medium break-words text-[var(--ui-text)] hover:underline"
                      >
                        {c.name}
                      </Link>
                      {c.code && (
                        <span className="ml-2 font-mono text-xs text-[var(--ui-text-subtle)]">
                          {c.code}
                        </span>
                      )}
                    </div>
                    <div className="ml-11 flex items-center gap-2 sm:ml-0">
                      <TrainingStatusBadge status={c.status} />
                      {canManageProgram && (
                        <MoveButtons
                          variant="compact"
                          itemName={c.name}
                          up={i > 0 ? moveCourseAction.bind(null, s, c.id, "up") : undefined}
                          down={
                            i < courses.length - 1
                              ? moveCourseAction.bind(null, s, c.id, "down")
                              : undefined
                          }
                        />
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            )}
            {canManageProgram && !archived && (
              <PanelFooter title="Add a course">
                <ActionForm
                  action={createCourseAction.bind(null, s, program.id)}
                  submitLabel="Add course"
                  variant="brand"
                  feedback="panel"
                  className={inlineForm}
                >
                  <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
                    <Field
                      appearance="ui"
                      label="Course name"
                      name="name"
                      required
                      maxLength={200}
                    />
                    <Field appearance="ui" label="Code" name="code" maxLength={50} optional />
                  </div>
                </ActionForm>
              </PanelFooter>
            )}
          </Panel>

          {/* Credential requirements */}
          <Panel
            id="requirements"
            title="Credential requirements"
            count={requirements.length}
            description="To get the certificate, a learner completes every course and passes the trainer's assessment. Courses are added here automatically."
          >
            {requirements.length === 0 ? (
              <EmptyState icon="my-progress" title="No requirements yet">
                {canManageProgram && !archived
                  ? "Add requirements below, such as courses to complete."
                  : "No credential requirements have been set for this program."}
              </EmptyState>
            ) : (
              <ul className="divide-y divide-[var(--ui-border)]">
                {requirements.map((r) => (
                  <li
                    key={r.id}
                    className="flex flex-col gap-2 px-5 py-3.5 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  >
                    <span className="flex min-w-0 items-start gap-2.5 text-[var(--ui-text)]">
                      <span
                        aria-hidden="true"
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-brand-50 text-xs text-brand-700 ring-1 ring-brand-200 dark:bg-brand-950 dark:text-brand-300 dark:ring-brand-800"
                      >
                        ✓
                      </span>
                      <span className="min-w-0 break-words">
                        <RequirementText r={r} />
                      </span>
                    </span>
                    {canManageProgram && (
                      <ActionForm
                        action={removeRequirementAction.bind(null, s, r.id)}
                        submitLabel="Remove"
                        variant="brandDanger"
                        className="flex shrink-0 flex-col gap-1 sm:items-end"
                        confirm={{
                          title: "Remove this requirement?",
                          description: (
                            <p>
                              Learners will no longer need to meet it to earn this program&apos;s
                              credential.
                            </p>
                          ),
                          confirmLabel: "Remove requirement",
                          pendingLabel: "Removing…",
                        }}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
            {canManageProgram && !archived && (
              <PanelFooter title="Add or change a requirement">
                <div className="flex flex-col divide-y divide-[var(--ui-border)]">
                  {requirementOptions.canRequireTrainerAssessment && (
                    <RequirementFormRow>
                      <ActionForm
                        action={addTrainerAssessmentRequirementAction.bind(null, s, program.id)}
                        submitLabel="Require the trainer's assessment"
                        variant="brandSecondary"
                        feedback="panel"
                        className="flex flex-col gap-2"
                      >
                        <p className="text-sm text-[var(--ui-text-muted)]">
                          Learners must pass the assessment their trainer writes for them.
                        </p>
                      </ActionForm>
                    </RequirementFormRow>
                  )}
                  {requirementOptions.courses.length > 0 && (
                    <RequirementFormRow>
                      <ActionForm
                        action={addCourseRequirementAction.bind(null, s, program.id)}
                        submitLabel="Require course"
                        variant="brandSecondary"
                        feedback="panel"
                        className={inlineForm}
                      >
                        <label className={selectLabel}>
                          Course
                          <select name="courseId" required className="ui-input font-normal">
                            {requirementOptions.courses.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      </ActionForm>
                    </RequirementFormRow>
                  )}
                  {requirementOptions.modules.length > 0 && (
                    <RequirementFormRow>
                      <ActionForm
                        action={addModuleRequirementAction.bind(null, s, program.id)}
                        submitLabel="Require module"
                        variant="brandSecondary"
                        feedback="panel"
                        className={inlineForm}
                      >
                        <label className={selectLabel}>
                          Module
                          <select name="moduleId" required className="ui-input font-normal">
                            {requirementOptions.modules.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.courseName} — {m.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      </ActionForm>
                    </RequirementFormRow>
                  )}
                </div>
              </PanelFooter>
            )}
          </Panel>
        </div>

        {/* Side column */}
        <div className="flex min-w-0 flex-col gap-8">
          {/* Stage 13.1: who receives and marks this program's assessment requests. */}
          <Panel
            id="assessor"
            title="Assessor"
            description="Gets a notification when a learner of this program asks for an assessment, and writes and marks it."
          >
            <dl className="divide-y divide-[var(--ui-border)] text-sm">
              <InfoRow label="Assessor">
                {assessor ? (
                  <span className="break-words">
                    {assessor.name}
                    {assessor.email && (
                      <span className="text-[var(--ui-text-subtle)]"> ({assessor.email})</span>
                    )}
                  </span>
                ) : program.assessorUserId ? (
                  <span className="text-[var(--ui-text-muted)]">
                    No longer an active assessor - choose another
                  </span>
                ) : (
                  <span className="text-[var(--ui-text-muted)]">
                    Not chosen - requests go to the cohort&apos;s trainers, or else to the managers
                  </span>
                )}
              </InfoRow>
            </dl>
            {canManageProgram && (
              <PanelFooter title="Choose the assessor">
                {assessors.length === 0 ? (
                  <p className="text-sm text-[var(--ui-text-muted)]">
                    No assessors in this organization yet. Invite someone with the Assessor role
                    first.
                  </p>
                ) : (
                  <ActionForm
                    action={setProgramAssessorAction.bind(null, s, program.id)}
                    submitLabel="Save assessor"
                    variant="brandSecondary"
                    feedback="panel"
                    className="flex flex-col gap-3"
                  >
                    <label className={selectLabel}>
                      Assessor
                      <select
                        name="assessorUserId"
                        defaultValue={assessor?.userId ?? ""}
                        className="ui-input font-normal"
                      >
                        <option value="">No assessor</option>
                        {assessors.map((a) => (
                          <option key={a.userId} value={a.userId}>
                            {a.name}
                            {a.email ? ` (${a.email})` : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  </ActionForm>
                )}
              </PanelFooter>
            )}
          </Panel>

          <Panel id="program-information" title="Program information">
            <dl className="divide-y divide-[var(--ui-border)] text-sm">
              <InfoRow label="Name">
                <span className="break-words">{program.name}</span>
              </InfoRow>
              <InfoRow label="Code">
                {program.code ? (
                  <code className="font-mono break-all">{program.code}</code>
                ) : (
                  <NotSet />
                )}
              </InfoRow>
              <InfoRow label="Status">
                <TrainingStatusBadge status={program.status} />
              </InfoRow>
              <InfoRow label="Created">
                <time dateTime={program.createdAt.toISOString()} className="tabular-nums">
                  {formatDate(program.createdAt)}
                </time>
              </InfoRow>
              <InfoRow label="Last updated">
                <time dateTime={program.updatedAt.toISOString()} className="tabular-nums">
                  {formatDate(program.updatedAt)}
                </time>
              </InfoRow>
            </dl>
          </Panel>

          {/* Stage 11.4: settings only - certificates are issued in a later stage. */}
          <Panel id="certificate-settings" title="Certificate settings">
            <dl className="divide-y divide-[var(--ui-border)] text-sm">
              <InfoRow label="Certificate title">
                <span className="break-words">{program.certificateTitle}</span>
              </InfoRow>
              <InfoRow label="Valid for">
                {program.certificateValidityMonths === null
                  ? "Never expires"
                  : `${program.certificateValidityMonths} month${program.certificateValidityMonths === 1 ? "" : "s"} after issue`}
              </InfoRow>
            </dl>
            {canManageProgram && (
              <PanelFooter title="Change certificate settings">
                <ActionForm
                  action={updateCertificateSettingsAction.bind(null, s, program.id)}
                  submitLabel="Save certificate settings"
                  variant="brandSecondary"
                  feedback="panel"
                  className="flex flex-col gap-3"
                >
                  <Field
                    appearance="ui"
                    label="Certificate title"
                    name="certificateTitle"
                    required
                    maxLength={200}
                    defaultValue={program.certificateTitle}
                  />
                  <Field
                    appearance="ui"
                    label="Valid for (months)"
                    name="certificateValidityMonths"
                    type="number"
                    min={1}
                    max={120}
                    step={1}
                    defaultValue={program.certificateValidityMonths ?? undefined}
                    optional
                    hint="1 to 120. Leave empty for certificates that never expire."
                  />
                </ActionForm>
              </PanelFooter>
            )}
          </Panel>

          {canManageProgram && (
            <Panel id="edit-program" title="Edit program">
              <div className="px-5 py-5">
                <EditProgramForm
                  slug={s}
                  program={{
                    id: program.id,
                    name: program.name,
                    code: program.code,
                    description: program.description,
                  }}
                />
              </div>
            </Panel>
          )}

          {canManageProgram && (
            <Panel id="program-status" title="Program status">
              <div className="flex flex-col gap-3 px-5 py-5 text-sm">
                <p className="text-[var(--ui-text-muted)]">
                  {archived
                    ? "Unarchive the program to add cohorts and enrollments again."
                    : "Archiving stops new cohorts and enrollments until the program is unarchived."}
                </p>
                <ActionForm
                  action={setProgramStatusAction.bind(
                    null,
                    s,
                    program.id,
                    archived ? "active" : "archived",
                  )}
                  submitLabel={archived ? "Unarchive program" : "Archive program"}
                  variant={archived ? "brandSecondary" : "brandDanger"}
                  feedback="panel"
                  className="flex flex-col gap-3"
                  confirm={
                    archived
                      ? undefined
                      : {
                          title: "Archive this program?",
                          description: (
                            <p>It will accept no new cohorts or enrollments until unarchived.</p>
                          ),
                          confirmLabel: "Archive program",
                          pendingLabel: "Archiving…",
                        }
                  }
                />
              </div>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}

function RequirementText({ r }: { r: Requirement }) {
  const muted = "text-[var(--ui-text-subtle)]";
  return (
    <>
      {r.kind === "course" && (
        <>
          Complete course <strong>{r.course?.name ?? "(unavailable)"}</strong>
        </>
      )}
      {r.kind === "module" && (
        <>
          Complete module <strong>{r.module?.name ?? "(unavailable)"}</strong>
          {r.course && <span className={muted}> ({r.course.name})</span>}
        </>
      )}
      {r.kind === "pass_assessment" && (
        <>
          Pass the <strong>trainer&apos;s assessment</strong>
          <span className={muted}> (questions written and marked by the trainer)</span>
        </>
      )}
    </>
  );
}

function RequirementFormRow({ children }: { children: ReactNode }) {
  return <div className="py-3 first:pt-0 last:pb-0">{children}</div>;
}
