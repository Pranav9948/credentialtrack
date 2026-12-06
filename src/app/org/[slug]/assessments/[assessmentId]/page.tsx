import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { getAssessmentPageData } from "@/server/training/views";
import { ActionForm } from "../../_training/action-form";
import {
  replaceAssessmentCriteriaAction,
  setAssessmentStatusAction,
  updateAssessmentAction,
} from "../../_training/actions";
import { CriteriaFields } from "../../_training/criteria-fields";
import { Badge, Field, Section, inputClass, listClass, orNotFound } from "../../_training/ui";

export const metadata = { title: "Assessment" };

/**
 * One assessment (Stage 11.2). Staff (programs:view) see it; owner/admin/coordinator
 * (programs:manage) get the edit, criteria and archive forms. Every change goes through a
 * trusted database function, which checks the same rules again.
 */
export default function AssessmentPage({
  params,
}: PageProps<"/org/[slug]/assessments/[assessmentId]">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <AssessmentView params={params} />
      </Suspense>
    </main>
  );
}

async function AssessmentView({
  params,
}: {
  params: Promise<{ slug: string; assessmentId: string }>;
}) {
  const { slug, assessmentId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.assessment,
    `/org/${slug}/assessments/${assessmentId}`,
  );
  const {
    assessment: a,
    program,
    courses,
    canManage,
  } = await orNotFound(getAssessmentPageData(access, assessmentId));
  const s = access.org.slug;
  const active = a.status === "active";
  const course = courses.find((c) => c.id === a.courseId);

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="programs" />

      <div>
        <Link
          href={`/org/${s}/programs/${program.id}`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← {program.name}
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          {a.title} <Badge>{a.status}</Badge>
        </h2>
        <p className="text-sm text-zinc-500">
          Pass mark {a.passMark}% · up to {a.maxAttempts}{" "}
          {a.maxAttempts === 1 ? "attempt" : "attempts"} · {a.possiblePoints} points in total
          {course && ` · course: ${course.name}`}
        </p>
        {a.description && (
          <p className="text-sm whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
            {a.description}
          </p>
        )}
      </div>

      <Section title="Criteria">
        <ol className={listClass}>
          {a.criteria.map((c) => (
            <li key={c.id} className="flex justify-between gap-4 p-3 text-sm">
              <span>
                <span className="mr-2 text-zinc-500">{c.position}.</span>
                {c.name}
              </span>
              <span>{c.maxPoints} points</span>
            </li>
          ))}
          <li className="flex justify-between gap-4 p-3 text-sm font-medium">
            <span>Total possible points</span>
            <span>{a.possiblePoints}</span>
          </li>
        </ol>
        <p className="text-xs text-zinc-500">
          A learner passes when their points reach the pass mark: points × 100 ≥ pass mark × total.
          Criteria and the pass mark lock once the first attempt is recorded.
        </p>
      </Section>

      {canManage && active && (
        <>
          <Section title="Edit assessment">
            <ActionForm
              action={updateAssessmentAction.bind(null, s, a.id)}
              submitLabel="Save changes"
              className="flex flex-col gap-3"
            >
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Title" name="title" required maxLength={200} defaultValue={a.title} />
                <Field
                  label="Pass mark (%)"
                  name="passMark"
                  type="number"
                  required
                  min={1}
                  max={100}
                  defaultValue={a.passMark}
                />
                <Field
                  label="Maximum attempts"
                  name="maxAttempts"
                  type="number"
                  required
                  min={1}
                  max={10}
                  defaultValue={a.maxAttempts}
                />
                <label className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">
                    Course <span className="text-zinc-500">(optional)</span>
                  </span>
                  <select name="courseId" defaultValue={a.courseId ?? ""} className={inputClass}>
                    <option value="">No course</option>
                    {courses
                      .filter((c) => c.status === "active" || c.id === a.courseId)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                  </select>
                </label>
              </div>
              <Field
                label="Description"
                name="description"
                maxLength={2000}
                optional
                defaultValue={a.description ?? ""}
              />
            </ActionForm>
          </Section>

          <Section title="Change criteria">
            <ActionForm
              action={replaceAssessmentCriteriaAction.bind(null, s, a.id)}
              submitLabel="Save criteria"
              confirmText="Replace all criteria of this assessment?"
              className="flex flex-col gap-3"
            >
              <CriteriaFields
                initial={a.criteria.map((c) => ({ name: c.name, maxPoints: c.maxPoints }))}
              />
            </ActionForm>
          </Section>
        </>
      )}

      {canManage && (
        <Section title={active ? "Archive" : "Reactivate"}>
          <ActionForm
            action={setAssessmentStatusAction.bind(null, s, a.id, active ? "archived" : "active")}
            submitLabel={active ? "Archive assessment" : "Reactivate assessment"}
            variant={active ? "danger" : "subtle"}
            confirmText={
              active
                ? "Archive this assessment? It keeps its history and accepts no new attempts."
                : undefined
            }
            lockAfterSuccess
          />
        </Section>
      )}
    </div>
  );
}
