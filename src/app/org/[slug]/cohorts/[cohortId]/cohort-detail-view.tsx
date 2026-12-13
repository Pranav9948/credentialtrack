import Link from "next/link";
import type { ReactNode } from "react";
import { Badge, TrainingStatusBadge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import { OrgSectionIcon } from "@/components/org-section-icons";
import type { MemberRole } from "@/server/authz/permissions";
import type { getCohortPageData } from "@/server/training/views";
import { ActionForm, type ActionConfirm } from "../../_training/action-form";
import {
  assignTrainerAction,
  completeEnrollmentAction,
  enrollLearnerAction,
  removeTrainerAction,
  setCohortStatusAction,
  withdrawEnrollmentAction,
} from "../../_training/actions";
import {
  Breadcrumb,
  EmptyState,
  InfoRow,
  Panel,
  PanelFooter,
  StatTile,
} from "../../_training/detail-ui";
import { formatDate } from "../../_training/ui";
import { EditCohortForm } from "./cohort-forms";

/**
 * Presentational part of /org/[slug]/cohorts/[cohortId]. The permission check and all data
 * loading stay in page.tsx; every form calls the same Server Action as before, and the server
 * checks permissions and the cohort rules again for each one. The numbers shown are counts of
 * the loaded enrollments - per-learner progress lives on the Progress page.
 */

type CohortPageData = Awaited<ReturnType<typeof getCohortPageData>>;
type Enrollment = CohortPageData["enrollments"][number];

const selectLabel = "flex min-w-0 flex-col gap-1.5 text-sm font-medium text-[var(--ui-text)]";
/** Field + button side by side from sm up; the result message spans the whole row. */
const inlineForm =
  "grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end sm:[&>[role=status]]:col-span-2";

/** Same button labels and confirmations as before; shown in an in-page dialog now. */
const STATUS_ACTIONS: Record<
  string,
  { label: string; variant: "brand" | "brandSecondary" | "brandDanger"; confirm?: ActionConfirm }
> = {
  active: { label: "Start cohort (active)", variant: "brand" },
  completed: {
    label: "Mark completed",
    variant: "brandSecondary",
    confirm: {
      title: "Mark this cohort as completed?",
      description: <p>It can no longer be changed.</p>,
      confirmLabel: "Mark completed",
      pendingLabel: "Saving…",
      tone: "primary",
    },
  },
  cancelled: {
    label: "Cancel cohort",
    variant: "brandDanger",
    confirm: {
      title: "Cancel this cohort?",
      description: <p>Active enrollments will be withdrawn. This cannot be undone.</p>,
      confirmLabel: "Cancel cohort",
      pendingLabel: "Cancelling…",
    },
  },
};

const ENROLLMENT_TONES = { active: "success", completed: "info", withdrawn: "neutral" } as const;

const WITHDRAWAL_REASONS: Record<string, string> = {
  staff: "by staff",
  membership_removed: "membership removed",
  cohort_cancelled: "cohort cancelled",
};

/** Calendar days from start to end, both included (YYYY-MM-DD dates, no time zone). */
function durationDays(start: string, end: string): number | null {
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  return Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 86_400_000) + 1 : null;
}

export function CohortDetailView({
  slug: s,
  orgName,
  role,
  data,
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  data: CohortPageData;
}) {
  const { cohort, program, enrollments, trainers } = data;
  const editable = data.canManageCohort && data.nextStatuses.length > 0;
  const canEnrollNow = data.canEnroll && data.openForEnrollment;
  const canAssignTrainer = data.canManageCohort && data.nextStatuses.length > 0;
  const count = (status: Enrollment["status"]) =>
    enrollments.filter((e) => e.status === status).length;
  const days = durationDays(cohort.startDate, cohort.endDate);
  const progressHref = `/org/${s}/cohorts/${cohort.id}/progress`;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={orgName} role={role} current="cohorts" />

      {/* Header */}
      <div className="flex flex-col gap-4">
        <Breadcrumb
          items={[
            { href: `/org/${s}/dashboard`, label: orgName },
            { href: `/org/${s}/cohorts`, label: "Cohorts" },
          ]}
          current={cohort.name}
        />

        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl min-w-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <h2 className="text-2xl font-semibold tracking-tight break-words text-[var(--ui-text)]">
                {cohort.name}
              </h2>
              <TrainingStatusBadge status={cohort.status} />
            </div>
            <p className="mt-1.5 text-sm text-[var(--ui-text-muted)]">
              Program{" "}
              <Link
                href={`/org/${s}/programs/${program.id}`}
                className="font-medium text-[var(--ui-text)] underline decoration-[var(--ui-border)] underline-offset-4 hover:decoration-current"
              >
                {program.name}
              </Link>
            </p>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-[var(--ui-text-muted)] tabular-nums">
              <span>
                <span className="sr-only">Dates: </span>
                {cohort.startDate} → {cohort.endDate}
              </span>
              {days !== null && (
                <span className="text-[var(--ui-text-subtle)]">
                  · {days} {days === 1 ? "day" : "days"}
                </span>
              )}
            </p>
          </div>
          <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:flex-wrap">
            {canEnrollNow && (
              <a href="#enroll" className="ui-btn ui-btn-primary min-h-10 text-sm">
                Enroll learner
              </a>
            )}
            {/* Everyone who can open this page (cohorts:view = staff) may view progress. */}
            <Link href={progressHref} className="ui-btn ui-btn-secondary min-h-10 text-sm">
              View progress
            </Link>
            {editable && (
              <a href="#edit-cohort" className="ui-btn ui-btn-ghost min-h-10 text-sm">
                Edit cohort
              </a>
            )}
          </div>
        </div>

        {data.canManageCohort && !editable && (
          <div
            role="note"
            className="rounded-card border border-[var(--ui-border)] bg-[var(--ui-surface-muted)] p-4 text-sm text-[var(--ui-text-muted)]"
          >
            This cohort is {cohort.status} and can no longer be changed.
          </div>
        )}

        <ul
          aria-label="Cohort summary"
          className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6"
        >
          <StatTile label="Learners enrolled" value={enrollments.length} />
          <StatTile label="Active" value={count("active")} />
          <StatTile label="Completed" value={count("completed")} />
          <StatTile label="Withdrawn" value={count("withdrawn")} />
          <StatTile label="Trainers" value={trainers.length} />
          <StatTile
            label="Duration"
            value={days ?? "—"}
            hint={days !== null ? "days" : undefined}
          />
        </ul>
      </div>

      <div className="grid items-start gap-8 lg:grid-cols-3">
        {/* Main column */}
        <div className="flex min-w-0 flex-col gap-8 lg:col-span-2">
          <Panel
            id="learners"
            title="Learners"
            count={enrollments.length}
            description="Everyone enrolled in this cohort. Open a learner to see their progress."
          >
            {enrollments.length === 0 ? (
              <EmptyState icon="members" title="No learners enrolled yet">
                {canEnrollNow
                  ? "Enroll the first learner below. Only active members with the learner role can be enrolled."
                  : "Learners appear here once they are enrolled in this cohort."}
              </EmptyState>
            ) : (
              <ul className="divide-y divide-[var(--ui-border)]">
                {enrollments.map((e) => (
                  <EnrollmentRow key={e.id} slug={s} enrollment={e} canEnroll={data.canEnroll} />
                ))}
              </ul>
            )}
            {data.canEnroll && (
              <PanelFooter id="enroll" title="Enroll a learner">
                {!data.openForEnrollment ? (
                  <p className="text-sm text-[var(--ui-text-muted)]">
                    This cohort is not open for new enrollments (it must be planned or active, in an
                    active program).
                  </p>
                ) : data.candidates.length === 0 ? (
                  <p className="text-sm text-[var(--ui-text-muted)]">
                    No learners available. Invite people as learners on the{" "}
                    <Link
                      href={`/org/${s}/members`}
                      className="font-medium text-[var(--ui-text)] underline underline-offset-4"
                    >
                      Members page
                    </Link>{" "}
                    first.
                  </p>
                ) : (
                  <ActionForm
                    action={enrollLearnerAction.bind(null, s, cohort.id)}
                    submitLabel="Enroll"
                    variant="brand"
                    feedback="panel"
                    className={inlineForm}
                  >
                    <label className={selectLabel}>
                      Learner
                      <select name="userId" required className="ui-input font-normal">
                        {data.candidates.map((m) => (
                          <option key={m.userId} value={m.userId}>
                            {m.name || "(no name)"} {m.email ? `<${m.email}>` : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  </ActionForm>
                )}
              </PanelFooter>
            )}
          </Panel>

          <Panel
            id="training"
            title="Training progress"
            description="Each learner's detailed progress has its own page."
          >
            <ul className="grid gap-3 p-5 sm:grid-cols-2">
              <LinkCard
                href={progressHref}
                icon="my-progress"
                title="Cohort progress"
                text="Each learner's progress on courses, assessments and the program's requirements."
              />
              <LinkCard
                href={`/org/${s}/programs/${program.id}`}
                icon="programs"
                title={program.name}
                text="The program's courses, assessments and credential requirements."
              />
            </ul>
          </Panel>
        </div>

        {/* Side column */}
        <div className="flex min-w-0 flex-col gap-8">
          <Panel id="information" title="Cohort information">
            <dl className="divide-y divide-[var(--ui-border)] text-sm">
              <InfoRow label="Program">
                <Link
                  href={`/org/${s}/programs/${program.id}`}
                  className="font-medium break-words hover:underline"
                >
                  {program.name}
                </Link>
              </InfoRow>
              <InfoRow label="Status">
                <TrainingStatusBadge status={cohort.status} />
              </InfoRow>
              <InfoRow label="Start date">
                <span className="tabular-nums">{cohort.startDate}</span>
              </InfoRow>
              <InfoRow label="End date">
                <span className="tabular-nums">{cohort.endDate}</span>
              </InfoRow>
              <InfoRow label="Created">
                <span className="tabular-nums">{formatDate(cohort.createdAt)}</span>
              </InfoRow>
              <InfoRow label="Last updated">
                <span className="tabular-nums">{formatDate(cohort.updatedAt)}</span>
              </InfoRow>
            </dl>
          </Panel>

          <Panel
            id="trainers"
            title="Trainers"
            count={trainers.length}
            description="Assessors who teach and review this cohort."
          >
            {trainers.length === 0 ? (
              <p className="px-5 py-4 text-sm text-[var(--ui-text-muted)]">No trainers assigned.</p>
            ) : (
              <ul className="divide-y divide-[var(--ui-border)]">
                {trainers.map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3">
                    <div className="min-w-0 flex-1 basis-40 text-sm">
                      <p className="font-medium break-words text-[var(--ui-text)]">
                        {t.name || "(no name)"}
                      </p>
                      {t.email && (
                        <p className="break-all text-[var(--ui-text-muted)]">{t.email}</p>
                      )}
                    </div>
                    {data.canManageCohort && (
                      <ActionForm
                        action={removeTrainerAction.bind(null, s, t.id)}
                        submitLabel="Remove"
                        submitAriaLabel={`Remove ${t.name || "trainer"}`}
                        variant="brandDanger"
                        className="flex flex-col items-end gap-1"
                        confirm={{
                          title: "Remove this trainer?",
                          description: (
                            <p>
                              <span className="font-medium text-[var(--ui-text)]">
                                {t.name || "This trainer"}
                              </span>{" "}
                              will be removed from the cohort.
                            </p>
                          ),
                          confirmLabel: "Remove trainer",
                          pendingLabel: "Removing…",
                        }}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
            {canAssignTrainer && (
              <PanelFooter title="Assign a trainer">
                {data.trainerCandidates.length === 0 ? (
                  <p className="text-sm text-[var(--ui-text-muted)]">
                    No assessors available to assign. Trainers must be active members with the
                    assessor role.
                  </p>
                ) : (
                  <ActionForm
                    action={assignTrainerAction.bind(null, s, cohort.id)}
                    submitLabel="Assign trainer"
                    variant="brandSecondary"
                    feedback="panel"
                    className="flex flex-col gap-3"
                  >
                    <label className={selectLabel}>
                      Assessor
                      <select name="userId" required className="ui-input font-normal">
                        {data.trainerCandidates.map((m) => (
                          <option key={m.userId} value={m.userId}>
                            {m.name || "(no name)"} {m.email ? `<${m.email}>` : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  </ActionForm>
                )}
              </PanelFooter>
            )}
          </Panel>

          {editable && (
            <>
              <Panel
                id="edit-cohort"
                title="Edit cohort"
                description="Change the name or the dates."
              >
                <div className="px-5 py-5">
                  <EditCohortForm
                    slug={s}
                    cohort={{
                      id: cohort.id,
                      name: cohort.name,
                      startDate: cohort.startDate,
                      endDate: cohort.endDate,
                    }}
                  />
                </div>
              </Panel>

              <Panel
                id="cohort-status"
                title="Cohort status"
                description={
                  cohort.status === "planned"
                    ? "Start the cohort when training begins, or cancel it."
                    : "Mark the cohort completed when training ends, or cancel it. Both are final."
                }
              >
                <div className="flex flex-col gap-3 px-5 py-5">
                  {data.nextStatuses.map((next) => {
                    const a = STATUS_ACTIONS[next];
                    return (
                      <ActionForm
                        key={next}
                        action={setCohortStatusAction.bind(null, s, cohort.id, next)}
                        submitLabel={a?.label ?? next}
                        variant={a?.variant ?? "brandSecondary"}
                        confirm={a?.confirm}
                        feedback="panel"
                        className="flex flex-col gap-2 [&_button]:w-full"
                      />
                    );
                  })}
                </div>
              </Panel>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function EnrollmentRow({
  slug: s,
  enrollment: e,
  canEnroll,
}: {
  slug: string;
  enrollment: Enrollment;
  canEnroll: boolean;
}) {
  const name = e.learner ? e.learner.name || "(no name)" : "(former member)";
  return (
    <li className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 gap-3">
        <span
          aria-hidden="true"
          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[var(--ui-surface-muted)] text-sm font-semibold text-[var(--ui-text-muted)] uppercase ring-1 ring-[var(--ui-border)]"
        >
          {e.learner?.name?.trim()?.[0] ?? "?"}
        </span>
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link
              href={`/org/${s}/enrollments/${e.id}/progress`}
              className="font-medium break-words text-[var(--ui-text)] hover:underline"
            >
              {name}
            </Link>
            <Badge tone={ENROLLMENT_TONES[e.status] ?? "neutral"} dot>
              <span className="capitalize">{e.status}</span>
            </Badge>
          </p>
          {e.learner?.email && (
            <p className="text-sm break-all text-[var(--ui-text-muted)]">{e.learner.email}</p>
          )}
          <p className="mt-1 text-xs text-[var(--ui-text-subtle)] tabular-nums">
            Enrolled {formatDate(e.enrolledAt)}
            {e.completedAt && ` · completed ${formatDate(e.completedAt)}`}
            {e.withdrawnAt &&
              ` · withdrawn ${formatDate(e.withdrawnAt)} (${
                WITHDRAWAL_REASONS[e.withdrawalReason ?? "staff"] ?? e.withdrawalReason
              })`}
          </p>
          {e.withdrawalNote && (
            <p className="mt-1 text-xs break-words text-[var(--ui-text-muted)]">
              Note: {e.withdrawalNote}
            </p>
          )}
          <Link
            href={`/org/${s}/enrollments/${e.id}/progress`}
            className="mt-1.5 inline-block text-xs font-medium text-brand-700 hover:underline dark:text-brand-300"
          >
            View progress <span className="sr-only">for {name}</span>→
          </Link>
        </div>
      </div>
      {canEnroll && e.status === "active" && (
        <div className="ml-12 flex flex-wrap items-start gap-2 sm:ml-0 sm:shrink-0 sm:justify-end">
          <ActionForm
            action={completeEnrollmentAction.bind(null, s, e.id)}
            submitLabel="Complete"
            submitAriaLabel={`Complete enrollment of ${name}`}
            variant="compact"
            className="flex flex-col items-end gap-1"
            confirm={{
              title: "Mark this enrollment as completed?",
              description: (
                <p>
                  <span className="font-medium text-[var(--ui-text)]">{name}</span> will be marked
                  as completed. This cannot be undone.
                </p>
              ),
              confirmLabel: "Mark completed",
              pendingLabel: "Saving…",
              tone: "primary",
            }}
          />
          <ActionForm
            action={withdrawEnrollmentAction.bind(null, s, e.id)}
            submitLabel="Withdraw"
            submitAriaLabel={`Withdraw ${name}`}
            variant="brandDanger"
            className="flex flex-col items-end gap-1 [&_button]:min-h-8 [&_button]:px-2.5 [&_button]:text-xs"
            confirm={{
              title: "Withdraw this learner?",
              description: (
                <p>
                  <span className="font-medium text-[var(--ui-text)]">{name}</span> will be
                  withdrawn from the cohort. This cannot be undone.
                </p>
              ),
              confirmLabel: "Withdraw learner",
              pendingLabel: "Withdrawing…",
              fields: (
                <label className="flex flex-col gap-1.5 text-sm font-medium text-[var(--ui-text)]">
                  <span>
                    Note{" "}
                    <span className="font-normal text-[var(--ui-text-subtle)]">(optional)</span>
                  </span>
                  <input
                    name="note"
                    maxLength={500}
                    placeholder="Why the learner is leaving"
                    className="ui-input font-normal"
                  />
                </label>
              ),
            }}
          />
        </div>
      )}
    </li>
  );
}

function LinkCard({
  href,
  icon,
  title,
  text,
}: {
  href: string;
  icon: string;
  title: string;
  text: ReactNode;
}) {
  return (
    <li className="relative flex gap-3 rounded-card border border-[var(--ui-border)] p-4 transition-colors hover:bg-[var(--ui-surface-muted)]">
      <span
        aria-hidden="true"
        className="flex size-9 shrink-0 items-center justify-center rounded-control bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300"
      >
        <OrgSectionIcon name={icon} className="size-5" />
      </span>
      <div className="min-w-0">
        <Link
          href={href}
          className="font-medium break-words text-[var(--ui-text)] after:absolute after:inset-0 hover:underline"
        >
          {title}
        </Link>
        <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">{text}</p>
      </div>
    </li>
  );
}
