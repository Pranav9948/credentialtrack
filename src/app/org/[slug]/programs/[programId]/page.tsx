import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { getProgramPageData } from "@/server/training/views";
import { ActionForm, MoveButtons } from "../../_training/action-form";
import {
  addAssessmentRequirementAction,
  addCourseRequirementAction,
  addModuleRequirementAction,
  removeRequirementAction,
  setMinimumHoursAction,
  setMinimumDurationAction,
  setCategoryHoursAction,
  updateCertificateSettingsAction,
  createCourseAction,
  moveCourseAction,
  createCohortAction,
  setProgramStatusAction,
  updateProgramAction,
  createAssessmentAction,
} from "../../_training/actions";
import { CriteriaFields } from "../../_training/criteria-fields";
import { HOUR_CATEGORY_LABELS, HOUR_CATEGORY_OPTIONS } from "../../_training/hours-format";
import { Badge, Field, Section, inputClass, listClass, orNotFound } from "../../_training/ui";

export const metadata = { title: "Program" };

export default function ProgramPage({ params }: PageProps<"/org/[slug]/programs/[programId]">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <ProgramDetail params={params} />
      </Suspense>
    </main>
  );
}

async function ProgramDetail({ params }: { params: Promise<{ slug: string; programId: string }> }) {
  const { slug, programId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.program,
    `/org/${slug}/programs/${programId}`,
  );
  const {
    program,
    cohorts,
    courses,
    requirements,
    requirementOptions,
    assessments,
    canManageProgram,
    canManageCohorts,
  } = await orNotFound(getProgramPageData(access, programId));
  const minHours = requirements.find((r) => r.kind === "min_hours");
  const minDuration = requirements.find((r) => r.kind === "minimum_programme_duration");
  const s = access.org.slug;
  const archived = program.status === "archived";

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="programs" />

      <div>
        <Link href={`/org/${s}/programs`} className="text-sm text-zinc-500 hover:underline">
          ← Programs
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          {program.name} {program.code && <span className="text-zinc-500">({program.code})</span>}{" "}
          <Badge>{program.status}</Badge>
        </h2>
        {program.description && (
          <p className="text-sm text-zinc-600 dark:text-zinc-400">{program.description}</p>
        )}
      </div>

      <Section title="Courses">
        {courses.length === 0 ? (
          <p className="text-sm text-zinc-500">No courses yet.</p>
        ) : (
          <ol className={listClass}>
            {courses.map((c, i) => (
              <li key={c.id} className="flex items-center justify-between gap-4 p-4">
                <div>
                  <span className="mr-2 text-sm text-zinc-500">{i + 1}.</span>
                  <Link href={`/org/${s}/courses/${c.id}`} className="font-medium hover:underline">
                    {c.name}
                  </Link>
                  {c.code && <span className="ml-2 text-sm text-zinc-500">{c.code}</span>}
                </div>
                <div className="flex items-center gap-2">
                  <Badge>{c.status}</Badge>
                  {canManageProgram && (
                    <MoveButtons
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
          <ActionForm
            action={createCourseAction.bind(null, s, program.id)}
            submitLabel="Add course"
            className="flex flex-wrap items-end gap-3"
          >
            <Field label="Course name" name="name" required maxLength={200} />
            <Field label="Code" name="code" maxLength={50} optional />
          </ActionForm>
        )}
      </Section>

      {/* Stage 11.2: assessments (the database decides who may change them). */}
      <Section title="Assessments">
        {assessments.length === 0 ? (
          <p className="text-sm text-zinc-500">No assessments yet.</p>
        ) : (
          <ul className={listClass}>
            {assessments.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-4 p-4">
                <div>
                  <Link
                    href={`/org/${s}/assessments/${a.id}`}
                    className="font-medium hover:underline"
                  >
                    {a.title}
                  </Link>
                  <p className="text-sm text-zinc-500">
                    Pass mark {a.passMark}% · up to {a.maxAttempts}{" "}
                    {a.maxAttempts === 1 ? "attempt" : "attempts"} · {a.criteriaCount}{" "}
                    {a.criteriaCount === 1 ? "criterion" : "criteria"}, {a.possiblePoints} points
                    {a.courseId &&
                      ` · course: ${courses.find((c) => c.id === a.courseId)?.name ?? "—"}`}
                  </p>
                </div>
                <Badge>{a.status}</Badge>
              </li>
            ))}
          </ul>
        )}
        {canManageProgram && !archived && (
          <details>
            <summary className="cursor-pointer text-sm font-medium">New assessment</summary>
            <ActionForm
              action={createAssessmentAction.bind(null, s, program.id)}
              submitLabel="Create assessment"
              lockAfterSuccess
              className="mt-3 flex flex-col gap-3"
            >
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Title" name="title" required maxLength={200} />
                <Field
                  label="Pass mark (%)"
                  name="passMark"
                  type="number"
                  required
                  min={1}
                  max={100}
                />
                <Field
                  label="Maximum attempts"
                  name="maxAttempts"
                  type="number"
                  required
                  min={1}
                  max={10}
                />
                <label className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">
                    Course <span className="text-zinc-500">(optional)</span>
                  </span>
                  <select name="courseId" defaultValue="" className={inputClass}>
                    <option value="">No course</option>
                    {courses
                      .filter((c) => c.status === "active")
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <Field label="Description" name="description" maxLength={2000} optional />
              <CriteriaFields />
            </ActionForm>
          </details>
        )}
      </Section>

      <Section title="Credential requirements">
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          What a learner must achieve to earn this program&apos;s credential.
        </p>
        {requirements.length === 0 ? (
          <p className="text-sm text-zinc-500">No requirements yet.</p>
        ) : (
          <ul className={listClass}>
            {requirements.map((r) => (
              <li
                key={r.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 p-3 text-sm"
              >
                <span>
                  {r.kind === "min_hours" && (
                    <>
                      At least <strong>{(r.minMinutes ?? 0) / 60}</strong> approved training hours
                    </>
                  )}
                  {r.kind === "category_hours" && (
                    <>
                      At least <strong>{(r.minMinutes ?? 0) / 60}</strong> approved hours of{" "}
                      <strong>
                        {r.hourCategory ? HOUR_CATEGORY_LABELS[r.hourCategory] : "(category)"}
                      </strong>{" "}
                      training
                    </>
                  )}
                  {r.kind === "course" && (
                    <>
                      Complete course <strong>{r.course?.name ?? "(unavailable)"}</strong>
                    </>
                  )}
                  {r.kind === "module" && (
                    <>
                      Complete module <strong>{r.module?.name ?? "(unavailable)"}</strong>
                      {r.course && <span className="text-zinc-500"> ({r.course.name})</span>}
                    </>
                  )}
                  {r.kind === "pass_assessment" && (
                    <>
                      Pass assessment <strong>{r.assessment?.title ?? "(unavailable)"}</strong>
                      <span className="text-zinc-500"> (a non-voided passing attempt)</span>
                    </>
                  )}
                  {r.kind === "minimum_programme_duration" && (
                    <>
                      Enrolled for at least <strong>{r.minDays}</strong>{" "}
                      {r.minDays === 1 ? "day" : "days"}
                      <span className="text-zinc-500"> (from the enrollment date)</span>
                    </>
                  )}
                </span>
                {canManageProgram && (
                  <ActionForm
                    action={removeRequirementAction.bind(null, s, r.id)}
                    submitLabel="Remove"
                    variant="danger"
                    confirmText="Remove this requirement?"
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {canManageProgram && !archived && (
          <div className="flex flex-col gap-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
            <ActionForm
              action={setMinimumHoursAction.bind(null, s, program.id)}
              submitLabel="Set minimum hours"
              variant="subtle"
              className="flex flex-wrap items-end gap-3"
            >
              <Field
                label="Minimum approved hours"
                name="hours"
                type="number"
                required
                min={0.25}
                step={0.25}
                max={10000}
                defaultValue={minHours ? minHours.minMinutes! / 60 : undefined}
              />
            </ActionForm>
            <ActionForm
              action={setCategoryHoursAction.bind(null, s, program.id)}
              submitLabel="Set category hours"
              variant="subtle"
              className="flex flex-wrap items-end gap-3"
            >
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium">Hour category</span>
                <select name="category" required className={inputClass}>
                  {HOUR_CATEGORY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <Field
                label="Minimum approved hours in it"
                name="hours"
                type="number"
                required
                min={0.25}
                step={0.25}
                max={10000}
              />
            </ActionForm>
            <ActionForm
              action={setMinimumDurationAction.bind(null, s, program.id)}
              submitLabel="Set minimum duration"
              variant="subtle"
              className="flex flex-wrap items-end gap-3"
            >
              <Field
                label="Minimum days enrolled"
                name="days"
                type="number"
                required
                min={1}
                step={1}
                max={3650}
                defaultValue={minDuration?.minDays ?? undefined}
              />
            </ActionForm>
            {requirementOptions.assessments.length > 0 && (
              <ActionForm
                action={addAssessmentRequirementAction.bind(null, s, program.id)}
                submitLabel="Require passing"
                variant="subtle"
                className="flex flex-wrap items-end gap-3"
              >
                <label className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">Assessment</span>
                  <select name="assessmentId" required className={inputClass}>
                    {requirementOptions.assessments.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.title}
                      </option>
                    ))}
                  </select>
                </label>
              </ActionForm>
            )}
            {requirementOptions.courses.length > 0 && (
              <ActionForm
                action={addCourseRequirementAction.bind(null, s, program.id)}
                submitLabel="Require course"
                variant="subtle"
                className="flex flex-wrap items-end gap-3"
              >
                <label className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">Course</span>
                  <select name="courseId" required className={inputClass}>
                    {requirementOptions.courses.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
              </ActionForm>
            )}
            {requirementOptions.modules.length > 0 && (
              <ActionForm
                action={addModuleRequirementAction.bind(null, s, program.id)}
                submitLabel="Require module"
                variant="subtle"
                className="flex flex-wrap items-end gap-3"
              >
                <label className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">Module</span>
                  <select name="moduleId" required className={inputClass}>
                    {requirementOptions.modules.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.courseName} — {m.name}
                      </option>
                    ))}
                  </select>
                </label>
              </ActionForm>
            )}
          </div>
        )}
      </Section>

      {/* Stage 11.4: settings only - certificates are issued in a later stage. */}
      <Section title="Certificate settings">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-zinc-500">Certificate title</dt>
          <dd className="break-words">{program.certificateTitle}</dd>
          <dt className="text-zinc-500">Valid for</dt>
          <dd>
            {program.certificateValidityMonths === null
              ? "Never expires"
              : `${program.certificateValidityMonths} month${program.certificateValidityMonths === 1 ? "" : "s"} after issue`}
          </dd>
        </dl>
        {canManageProgram && (
          <ActionForm
            action={updateCertificateSettingsAction.bind(null, s, program.id)}
            submitLabel="Save certificate settings"
            variant="subtle"
            className="flex max-w-md flex-col gap-3"
          >
            <Field
              label="Certificate title"
              name="certificateTitle"
              required
              maxLength={200}
              defaultValue={program.certificateTitle}
            />
            <Field
              label="Valid for (months, 1-120; leave empty for never expires)"
              name="certificateValidityMonths"
              type="number"
              min={1}
              max={120}
              step={1}
              defaultValue={program.certificateValidityMonths ?? undefined}
              optional
            />
          </ActionForm>
        )}
      </Section>

      <Section title="Cohorts">
        {cohorts.length === 0 ? (
          <p className="text-sm text-zinc-500">No cohorts yet.</p>
        ) : (
          <ul className={listClass}>
            {cohorts.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-4 p-4">
                <div>
                  <Link href={`/org/${s}/cohorts/${c.id}`} className="font-medium hover:underline">
                    {c.name}
                  </Link>
                  <p className="text-sm text-zinc-500">
                    {c.startDate} → {c.endDate}
                  </p>
                </div>
                <Badge>{c.status}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {canManageCohorts && !archived && (
        <Section title="New cohort">
          <ActionForm
            action={createCohortAction.bind(null, s, program.id)}
            submitLabel="Create cohort"
            className="flex max-w-md flex-col gap-3"
          >
            <Field label="Name" name="name" required maxLength={200} />
            <Field label="Start date" name="startDate" type="date" required />
            <Field label="End date" name="endDate" type="date" required />
            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium">Starting status</span>
              <select name="status" defaultValue="planned" className={inputClass}>
                <option value="planned">Planned</option>
                <option value="active">Active</option>
              </select>
            </label>
          </ActionForm>
        </Section>
      )}
      {canManageCohorts && archived && (
        <p className="text-sm text-zinc-500">Unarchive this program to add cohorts.</p>
      )}

      {canManageProgram && (
        <Section title="Edit program">
          <ActionForm
            action={updateProgramAction.bind(null, s, program.id)}
            submitLabel="Save program"
            className="flex max-w-md flex-col gap-3"
          >
            <Field label="Name" name="name" required maxLength={200} defaultValue={program.name} />
            <Field label="Code" name="code" maxLength={50} defaultValue={program.code} optional />
            <Field
              label="Description"
              name="description"
              type="textarea"
              maxLength={2000}
              defaultValue={program.description}
              optional
            />
          </ActionForm>
          <ActionForm
            action={setProgramStatusAction.bind(
              null,
              s,
              program.id,
              archived ? "active" : "archived",
            )}
            submitLabel={archived ? "Unarchive program" : "Archive program"}
            variant={archived ? "subtle" : "danger"}
            confirmText={
              archived
                ? undefined
                : "Archive this program? It will accept no new cohorts or enrollments until unarchived."
            }
          />
        </Section>
      )}
    </div>
  );
}
