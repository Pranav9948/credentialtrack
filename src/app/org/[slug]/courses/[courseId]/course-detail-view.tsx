import Link from "next/link";
import { TrainingStatusBadge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { Material } from "@/server/training/materials";
import type { getCoursePageData } from "@/server/training/views";
import { ActionForm } from "../../_training/action-form";
import { setCourseStatusAction } from "../../_training/actions";
import {
  Breadcrumb,
  EmptyState,
  InfoRow,
  NotSet,
  Panel,
  PanelFooter,
  StatTile,
} from "../../_training/detail-ui";
import { MaterialsSection } from "../../_training/materials-section";
import { formatDate } from "../../_training/ui";
import { AddModuleForm, EditCourseForm, ModuleListItem } from "./course-forms";

/**
 * Presentational part of /org/[slug]/courses/[courseId]. The permission check and all data
 * loading stay in page.tsx; every form calls the same Server Action as before, and the server
 * checks permissions again for each one. Counts are computed from the data already loaded.
 */

type CoursePageData = Awaited<ReturnType<typeof getCoursePageData>>;

export function CourseDetailView({
  slug: s,
  orgName,
  role,
  data,
  materials,
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  data: CoursePageData;
  materials: Material[];
}) {
  const { course, program, modules, canManage } = data;
  const archived = course.status === "archived";
  const activeModules = modules.filter((m) => m.status === "active").length;
  const availableMaterials = materials.filter((m) => m.status === "available").length;
  const materialsPerModule = new Map<string, number>();
  for (const m of materials) {
    if (m.moduleId)
      materialsPerModule.set(m.moduleId, (materialsPerModule.get(m.moduleId) ?? 0) + 1);
  }
  const programHref = `/org/${s}/programs/${program.id}`;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={orgName} role={role} current="programs" />

      {/* Header */}
      <div className="flex flex-col gap-4">
        <Breadcrumb
          items={[
            { href: `/org/${s}/dashboard`, label: orgName },
            { href: `/org/${s}/programs`, label: "Programs" },
            { href: programHref, label: program.name },
          ]}
          current={course.name}
        />

        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <h2 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)]">
                {course.name}
              </h2>
              <TrainingStatusBadge status={course.status} />
            </div>
            {course.code && (
              <p className="mt-1.5">
                <span className="sr-only">Course code: </span>
                <code className="rounded-md bg-[var(--ui-surface-muted)] px-2 py-0.5 font-mono text-xs text-[var(--ui-text-muted)] ring-1 ring-[var(--ui-border)]">
                  {course.code}
                </code>
              </p>
            )}
            {course.description ? (
              <p className="mt-3 text-sm leading-6 break-words whitespace-pre-line text-[var(--ui-text-muted)]">
                {course.description}
              </p>
            ) : (
              <p className="mt-3 text-sm text-[var(--ui-text-subtle)] italic">
                No description yet.
              </p>
            )}
          </div>

          <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start">
            <Link href={programHref} className="ui-btn ui-btn-ghost min-h-10 text-sm">
              <span aria-hidden="true">←</span> Back to program
            </Link>
            {canManage && !archived && (
              <a href="#new-module" className="ui-btn ui-btn-primary min-h-10 text-sm">
                Add module
              </a>
            )}
            {canManage && (
              <a href="#edit-course" className="ui-btn ui-btn-secondary min-h-10 text-sm">
                Edit course
              </a>
            )}
            {canManage && (
              <ActionForm
                action={setCourseStatusAction.bind(
                  null,
                  s,
                  course.id,
                  archived ? "active" : "archived",
                )}
                submitLabel={archived ? "Unarchive course" : "Archive course"}
                variant={archived ? "brandSecondary" : "brandDanger"}
                feedback="panel"
                className="flex flex-col gap-2 sm:max-w-xs [&>div>button]:min-h-10 [&>div>button]:w-full sm:[&>div>button]:w-auto"
                confirm={
                  archived
                    ? undefined
                    : {
                        title: "Archive this course?",
                        description: (
                          <p>
                            It will accept no new modules or materials, and learners can no longer
                            open its materials until it is unarchived.
                          </p>
                        ),
                        confirmLabel: "Archive course",
                        pendingLabel: "Archiving…",
                      }
                }
              />
            )}
          </div>
        </div>

        {archived && (
          <div
            role="note"
            className="rounded-card border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-100"
          >
            <p className="font-medium">This course is archived.</p>
            <p className="mt-0.5">
              It accepts no new modules or materials until it is unarchived.
              {canManage && " Use “Unarchive course” above to make it active again."}
            </p>
          </div>
        )}

        <ul aria-label="Course summary" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <StatTile label="Modules" value={modules.length} />
          <StatTile label="Active modules" value={activeModules} />
          <StatTile label="Archived modules" value={modules.length - activeModules} />
          <StatTile
            label="Learning materials"
            value={materials.length}
            hint={`${availableMaterials} available to learners`}
          />
        </ul>
      </div>

      <div className="grid items-start gap-8 lg:grid-cols-3">
        {/* Main column */}
        <div className="flex min-w-0 flex-col gap-8 lg:col-span-2">
          <Panel
            id="modules"
            title="Modules"
            count={modules.length}
            description="The parts of this course, in the order learners take them."
          >
            {modules.length === 0 ? (
              <EmptyState icon="programs" title="No modules yet">
                {canManage && !archived
                  ? "Split the course into modules so learners know what to study first. Add the first one below."
                  : "No modules have been added to this course yet."}
              </EmptyState>
            ) : (
              <ol className="divide-y divide-[var(--ui-border)]">
                {modules.map((m, i) => (
                  <ModuleListItem
                    key={m.id}
                    slug={s}
                    module={{
                      id: m.id,
                      name: m.name,
                      description: m.description,
                      status: m.status,
                    }}
                    position={i + 1}
                    isFirst={i === 0}
                    isLast={i === modules.length - 1}
                    materialCount={materialsPerModule.get(m.id) ?? 0}
                    canManage={canManage}
                  />
                ))}
              </ol>
            )}
            {canManage && !archived && (
              <PanelFooter id="new-module" title="Add a module">
                <AddModuleForm slug={s} courseId={course.id} />
              </PanelFooter>
            )}
            {canManage && archived && (
              <p className="border-t border-[var(--ui-border)] px-5 py-4 text-sm text-[var(--ui-text-muted)]">
                Unarchive this course to add modules.
              </p>
            )}
          </Panel>

          <MaterialsSection
            slug={s}
            courseId={course.id}
            materials={materials}
            modules={modules.filter((m) => m.status === "active")}
            moduleNames={new Map(modules.map((m) => [m.id, m.name]))}
            canManage={canManage}
            courseArchived={archived}
          />
        </div>

        {/* Side column */}
        <div className="flex min-w-0 flex-col gap-8">
          <Panel id="course-information" title="Course information">
            <dl className="divide-y divide-[var(--ui-border)] text-sm">
              <InfoRow label="Program">
                <Link href={programHref} className="break-words hover:underline">
                  {program.name}
                </Link>
              </InfoRow>
              <InfoRow label="Code">
                {course.code ? (
                  <code className="font-mono break-all">{course.code}</code>
                ) : (
                  <NotSet />
                )}
              </InfoRow>
              <InfoRow label="Status">
                <TrainingStatusBadge status={course.status} />
              </InfoRow>
              <InfoRow label="Completion">
                {course.isPractical
                  ? "Practical - marked complete by the trainer"
                  : "Automatic - when all materials are done"}
              </InfoRow>
              <InfoRow label="Created">
                <time dateTime={course.createdAt.toISOString()} className="tabular-nums">
                  {formatDate(course.createdAt)}
                </time>
              </InfoRow>
              <InfoRow label="Last updated">
                <time dateTime={course.updatedAt.toISOString()} className="tabular-nums">
                  {formatDate(course.updatedAt)}
                </time>
              </InfoRow>
            </dl>
          </Panel>

          {canManage && (
            <Panel id="edit-course" title="Edit course">
              <div className="px-5 py-5">
                <EditCourseForm
                  slug={s}
                  course={{
                    id: course.id,
                    name: course.name,
                    code: course.code,
                    description: course.description,
                    isPractical: course.isPractical,
                  }}
                />
              </div>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
