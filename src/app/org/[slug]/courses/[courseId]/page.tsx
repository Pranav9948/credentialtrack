import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { listCourseMaterials } from "@/server/training/materials";
import { getCoursePageData } from "@/server/training/views";
import { ActionForm, MoveButtons } from "../../_training/action-form";
import {
  createModuleAction,
  moveModuleAction,
  setCourseStatusAction,
  setModuleStatusAction,
  updateCourseAction,
  updateModuleAction,
} from "../../_training/actions";
import { MaterialsSection } from "../../_training/materials-section";
import { Badge, Field, Section, listClass, orNotFound } from "../../_training/ui";

export const metadata = { title: "Course" };

export default function CoursePage({ params }: PageProps<"/org/[slug]/courses/[courseId]">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <CourseDetail params={params} />
      </Suspense>
    </main>
  );
}

async function CourseDetail({ params }: { params: Promise<{ slug: string; courseId: string }> }) {
  const { slug, courseId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.course,
    `/org/${slug}/courses/${courseId}`,
  );
  const { course, program, modules, canManage } = await orNotFound(
    getCoursePageData(access, courseId),
  );
  const s = access.org.slug;
  const archived = course.status === "archived";
  // Stage 9.6: never a storage key or a link; "Open" goes through the checked open route.
  const courseMaterials = await listCourseMaterials(access, course.id);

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
          {course.name} {course.code && <span className="text-zinc-500">({course.code})</span>}{" "}
          <Badge>{course.status}</Badge>
        </h2>
        {course.description && (
          <p className="text-sm text-zinc-600 dark:text-zinc-400">{course.description}</p>
        )}
      </div>

      <Section title="Modules">
        {modules.length === 0 ? (
          <p className="text-sm text-zinc-500">No modules yet.</p>
        ) : (
          <ol className={listClass}>
            {modules.map((m, i) => (
              <li key={m.id} className="flex flex-col gap-2 p-4">
                <div className="flex items-center justify-between gap-4">
                  <p>
                    <span className="mr-2 text-sm text-zinc-500">{i + 1}.</span>
                    <span className="font-medium">{m.name}</span> <Badge>{m.status}</Badge>
                  </p>
                  {canManage && (
                    <MoveButtons
                      up={i > 0 ? moveModuleAction.bind(null, s, m.id, "up") : undefined}
                      down={
                        i < modules.length - 1
                          ? moveModuleAction.bind(null, s, m.id, "down")
                          : undefined
                      }
                    />
                  )}
                </div>
                {m.description && (
                  <p className="text-sm text-zinc-600 dark:text-zinc-400">{m.description}</p>
                )}
                {canManage && (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-zinc-500">Edit module</summary>
                    <div className="mt-2 flex flex-wrap items-start gap-4">
                      <ActionForm
                        action={updateModuleAction.bind(null, s, m.id)}
                        submitLabel="Save module"
                        variant="subtle"
                        className="flex flex-wrap items-end gap-3"
                      >
                        <Field
                          label="Name"
                          name="name"
                          required
                          maxLength={200}
                          defaultValue={m.name}
                        />
                        <Field
                          label="Description"
                          name="description"
                          maxLength={2000}
                          defaultValue={m.description}
                          optional
                        />
                      </ActionForm>
                      <ActionForm
                        action={setModuleStatusAction.bind(
                          null,
                          s,
                          m.id,
                          m.status === "archived" ? "active" : "archived",
                        )}
                        submitLabel={m.status === "archived" ? "Unarchive" : "Archive"}
                        variant={m.status === "archived" ? "subtle" : "danger"}
                      />
                    </div>
                  </details>
                )}
              </li>
            ))}
          </ol>
        )}
        {canManage && !archived && (
          <ActionForm
            action={createModuleAction.bind(null, s, course.id)}
            submitLabel="Add module"
            className="flex flex-wrap items-end gap-3"
          >
            <Field label="Module name" name="name" required maxLength={200} />
            <Field label="Description" name="description" maxLength={2000} optional />
          </ActionForm>
        )}
        {canManage && archived && (
          <p className="text-sm text-zinc-500">Unarchive this course to add modules.</p>
        )}
      </Section>

      <MaterialsSection
        slug={s}
        courseId={course.id}
        materials={courseMaterials}
        modules={modules.filter((m) => m.status === "active")}
        moduleNames={new Map(modules.map((m) => [m.id, m.name]))}
        canManage={canManage}
        courseArchived={archived}
      />

      {canManage && (
        <Section title="Edit course">
          <ActionForm
            action={updateCourseAction.bind(null, s, course.id)}
            submitLabel="Save course"
            className="flex max-w-md flex-col gap-3"
          >
            <Field label="Name" name="name" required maxLength={200} defaultValue={course.name} />
            <Field label="Code" name="code" maxLength={50} defaultValue={course.code} optional />
            <Field
              label="Description"
              name="description"
              type="textarea"
              maxLength={2000}
              defaultValue={course.description}
              optional
            />
          </ActionForm>
          <ActionForm
            action={setCourseStatusAction.bind(
              null,
              s,
              course.id,
              archived ? "active" : "archived",
            )}
            submitLabel={archived ? "Unarchive course" : "Archive course"}
            variant={archived ? "subtle" : "danger"}
            confirmText={
              archived ? undefined : "Archive this course? It will accept no new modules."
            }
          />
        </Section>
      )}
    </div>
  );
}
