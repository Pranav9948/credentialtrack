import Link from "next/link";
import type { ReactNode } from "react";
import { Badge, TrainingStatusBadge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { ProgressCount } from "@/server/training/material-progress";
import type { MyRequestState } from "@/server/training/assessment-requests";
import type { CertificateView } from "@/server/training/certificates";
import type { Eligibility } from "@/server/training/eligibility";
import type {
  CompletionRecord,
  MyEnrollmentProgress,
  MyProgress,
  RequirementInfo,
} from "@/server/training/progress";
import type { RequirementKind } from "@/server/db/schema";
import { EmptyState } from "../_training/detail-ui";
import {
  certificateDownloadHref,
  displayState,
  remainingText,
} from "../_training/certificate-format";
import { StateBadge } from "../_training/certificate-ui";
import { eligibilityChecklist, eligibilityHeadline } from "../_training/eligibility-format";
import {
  completionTarget,
  metLabel,
  progressLabel,
  requirementHint,
  requirementLabel,
  requirementStatus,
} from "../_training/progress-format";
import { formatDate } from "../_training/ui";
import {
  learnerAssessmentStep,
  marksText,
  requestStatusInfo,
  type RequestStatusInfo,
} from "../_training/assessment-request-format";

/**
 * My progress (redesign of the Stage 8.6 / 11.x page). Display only: every number, met / not
 * met and the eligibility verdict come from the loaders (getMyProgress, the database's
 * app.evaluate_eligibility and the learner's own trainer-assessment requests); the wording comes
 * from the existing format helpers. Nothing here decides progress or eligibility. When the
 * eligibility explanation disagrees with the database, no verdict and no checklist are shown
 * (as before). Learners see no staff notes, void reasons or revocation reasons.
 */

export interface EnrollmentExtras {
  /** Stage 13: the learner's trainer assessment for this enrollment (null: unavailable). */
  request: MyRequestState | null;
  certificates: CertificateView[];
}

const ENROLLMENT_TONE = { active: "success", completed: "info", withdrawn: "neutral" } as const;

export function MyProgressView({
  slug: s,
  orgName,
  role,
  progress,
  extras,
  learning = {},
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  progress: MyProgress;
  extras: Record<string, EnrollmentExtras>;
  /** Program id -> course-material progress (the same figure as My training). */
  learning?: Record<string, ProgressCount>;
}) {
  const list = progress.enrollments;
  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={orgName} role={role} current="my-progress" />

      {/* Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="max-w-2xl min-w-0">
          <h2 className="text-2xl font-semibold tracking-tight text-[var(--ui-text)]">
            My progress
          </h2>
          <p className="mt-1.5 text-sm text-[var(--ui-text-muted)]">
            Track your progress toward each program&apos;s requirements and see whether you are
            eligible for certification. Courses complete automatically when you finish their
            materials; then you ask your trainer for your assessment.
          </p>
          <p className="mt-1 text-xs text-[var(--ui-text-subtle)]">
            Checked{" "}
            <time dateTime={progress.asOf.toISOString()} className="tabular-nums">
              {progress.asOf.toISOString().slice(0, 16).replace("T", " ")} UTC
            </time>
          </p>
        </div>
        <nav aria-label="Related pages" className="flex flex-wrap gap-2">
          <Link href={`/org/${s}/my-training`} className={linkButton}>
            My training
          </Link>
          <Link href={`/org/${s}/my-certificates`} className={linkButton}>
            My certificates
          </Link>
        </nav>
      </div>

      {list.length === 0 ? (
        <div className="ui-card">
          <EmptyState icon="my-progress" title="No progress yet">
            You are not enrolled in any cohort yet. Your progress appears here once you are
            enrolled. Your course materials are on{" "}
            <Link
              href={`/org/${s}/my-training`}
              className="font-medium text-[var(--ui-text)] underline underline-offset-4"
            >
              My training
            </Link>
            .
          </EmptyState>
        </div>
      ) : (
        <>
          {list.length > 1 && (
            <EnrollmentIndex enrollments={list} extras={extras} learning={learning} />
          )}
          {list.map((e) => (
            <EnrollmentProgress
              key={e.enrollmentId}
              slug={s}
              e={e}
              extras={extras[e.enrollmentId]}
              learning={e.program ? learning[e.program.id] : undefined}
            />
          ))}
        </>
      )}
    </div>
  );
}

const linkButton = "ui-btn ui-btn-secondary min-h-10 px-3 text-sm";

// --------------------------------------------------------------------------- small pieces

/** A card with a heading (h4: the enrollment title is the h3). */
function Card({
  id,
  title,
  aside,
  description,
  children,
}: {
  id: string;
  title: string;
  aside?: ReactNode;
  description?: string;
  children: ReactNode;
}) {
  const titleId = `${id}-title`;
  return (
    <section id={id} aria-labelledby={titleId} className="ui-card scroll-mt-24 overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-[var(--ui-border)] px-5 py-4">
        <div className="min-w-0">
          <h4 id={titleId} className="font-semibold text-[var(--ui-text)]">
            {title}
          </h4>
          {description && (
            <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">{description}</p>
          )}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Bar({
  value,
  label,
  done,
  size = "sm",
}: {
  /** 0..100. */
  value: number;
  label: string;
  done: boolean;
  size?: "sm" | "lg";
}) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
      className={`w-full overflow-hidden rounded-full bg-[var(--ui-surface-muted)] ring-1 ring-[var(--ui-border)] ring-inset ${size === "lg" ? "h-2.5" : "h-1.5"}`}
    >
      <div
        className={`h-full rounded-full ${done ? "bg-emerald-500" : "bg-brand-600 dark:bg-brand-400"}`}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function MetMark({ met }: { met: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[0.7rem] font-bold ${
        met
          ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
          : "bg-[var(--ui-surface-muted)] text-[var(--ui-text-subtle)] ring-1 ring-[var(--ui-border)]"
      }`}
    >
      {met ? "✓" : ""}
    </span>
  );
}

const eligibilityTone = {
  eligible: "success",
  "not-eligible": "warning",
  unconfirmed: "danger",
} as const;

// --------------------------------------------------------------------------- index

/** With several enrollments: one line each, linking to its section. */
function EnrollmentIndex({
  enrollments,
  extras,
  learning,
}: {
  enrollments: MyEnrollmentProgress[];
  extras: Record<string, EnrollmentExtras>;
  learning: Record<string, ProgressCount>;
}) {
  return (
    <nav aria-label="Your enrollments" className="ui-card overflow-hidden">
      <ul className="divide-y divide-[var(--ui-border)]">
        {enrollments.map((e) => {
          const headline = eligibilityHeadline(e.eligibility);
          const p = e.progress;
          const mats = e.program ? learning[e.program.id] : undefined;
          const percent = e.available && mats && mats.total > 0 ? mats.percent : null;
          const matsDone = Boolean(mats && mats.total > 0 && mats.completed === mats.total);
          const courses = e.completions.filter(
            (c) => c.status === "active" && c.kind === "course",
          ).length;
          const next = nextAssessment(extras[e.enrollmentId]);
          return (
            <li key={e.enrollmentId}>
              <a
                href={`#enrollment-${e.enrollmentId}`}
                className="flex flex-col gap-2 px-5 py-3 hover:bg-[var(--ui-surface-muted)]/60 sm:flex-row sm:items-center sm:justify-between"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <span className="block text-sm font-medium break-words text-[var(--ui-text)]">
                    {e.program?.name ?? "Program"} — {e.cohort?.name ?? "Cohort"}
                  </span>
                  {percent !== null ? (
                    <span className="flex max-w-md items-center gap-3">
                      <span className="flex-1">
                        <Bar
                          value={percent}
                          label={`${e.program?.name ?? "Program"} course materials`}
                          done={matsDone}
                        />
                      </span>
                      <span className="text-sm font-semibold text-[var(--ui-text)] tabular-nums">
                        {percent}%
                      </span>
                    </span>
                  ) : (
                    <span className="text-xs text-[var(--ui-text-subtle)]">
                      {e.available ? progressLabel(e.progress) : "Progress unavailable"}
                    </span>
                  )}
                  {e.available && (
                    <span className="text-xs text-[var(--ui-text-subtle)] tabular-nums">
                      {mats && `${mats.completed} of ${mats.total} materials · `}
                      {courses} {courses === 1 ? "course" : "courses"} completed
                      {p?.applicable && ` · ${metLabel(p)}`}
                      {next && (
                        <>
                          {" · Assessment: "}
                          <span className="font-medium text-[var(--ui-text-muted)]">
                            {next.status.label}
                          </span>
                        </>
                      )}
                    </span>
                  )}
                </span>
                <span className="flex flex-wrap gap-2">
                  <Badge tone={ENROLLMENT_TONE[e.status]} dot>
                    <span className="capitalize">{e.status}</span>
                  </Badge>
                  {e.available && e.eligibility && (
                    <Badge tone={eligibilityTone[headline.tone]}>{headline.title}</Badge>
                  )}
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

// --------------------------------------------------------------------------- one enrollment

/** Stage 13: the assessment status line for one enrollment (null when unavailable). */
function nextAssessment(
  extras: EnrollmentExtras | undefined,
): { title: string; status: RequestStatusInfo } | null {
  const r = extras?.request;
  if (!r) return null;
  const step = learnerAssessmentStep(r);
  const title = "Trainer assessment";
  if (step === "locked") {
    return {
      title,
      status: {
        label: "Finish your courses first",
        tone: "neutral",
        hint: "When every course is complete you can ask your trainer for your assessment.",
      },
    };
  }
  if (step === "can_ask") {
    return {
      title,
      status: {
        label: r.latest?.status === "failed" ? "Not passed - ask again" : "Ready to ask",
        tone: "brand",
        hint: "Ask for your assessment on My training.",
      },
    };
  }
  return { title, status: requestStatusInfo(r.latest!.status, "learner") };
}

function EnrollmentProgress({
  slug: s,
  e,
  extras,
  learning,
}: {
  slug: string;
  e: MyEnrollmentProgress;
  extras: EnrollmentExtras | undefined;
  learning: ProgressCount | undefined;
}) {
  const sectionId = `enrollment-${e.enrollmentId}`;
  const titleId = `${sectionId}-title`;
  return (
    <section id={sectionId} aria-labelledby={titleId} className="flex scroll-mt-24 flex-col gap-4">
      {/* Program, cohort, status */}
      <div className="flex flex-col gap-3 border-b border-[var(--ui-border)] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm font-medium break-words text-brand-700 dark:text-brand-300">
            {e.program?.name ?? "Program"}
          </p>
          <h3
            id={titleId}
            className="mt-0.5 text-xl font-semibold break-words text-[var(--ui-text)]"
          >
            {e.cohort?.name ?? "Cohort"}
          </h3>
          <p className="mt-1 text-sm text-[var(--ui-text-muted)] tabular-nums">
            {e.cohort && (
              <>
                Cohort <time dateTime={e.cohort.startDate}>{e.cohort.startDate}</time>
                <span aria-hidden="true"> → </span>
                <span className="sr-only"> to </span>
                <time dateTime={e.cohort.endDate}>{e.cohort.endDate}</time>
                {" · "}
              </>
            )}
            Enrolled <time dateTime={e.enrolledAt.toISOString()}>{formatDate(e.enrolledAt)}</time>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={ENROLLMENT_TONE[e.status]} dot>
            Enrollment: <span className="capitalize">{e.status}</span>
          </Badge>
          {e.cohort && (
            <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ui-text-subtle)]">
              Cohort <TrainingStatusBadge status={e.cohort.status} />
            </span>
          )}
        </div>
      </div>

      {!e.available ? (
        <div className="ui-card px-5 py-4 text-sm text-[var(--ui-text-muted)]">
          Progress unavailable: this enrollment belongs to an earlier membership.
        </div>
      ) : (
        <AvailableProgress slug={s} e={e} extras={extras} learning={learning} />
      )}
    </section>
  );
}

function AvailableProgress({
  slug: s,
  e,
  extras,
  learning,
}: {
  slug: string;
  e: MyEnrollmentProgress;
  extras: EnrollmentExtras | undefined;
  learning: ProgressCount | undefined;
}) {
  const id = e.enrollmentId;
  const certificates = extras?.certificates ?? [];
  const rows = requirementRows(e);
  const headline = eligibilityHeadline(e.eligibility);
  const next = nextAssessment(extras);
  const coursesCompleted = e.completions.filter(
    (c) => c.status === "active" && c.kind === "course",
  ).length;
  const p = e.progress;
  // The headline figure is the course materials (same as My training); the certification
  // requirements are counted separately below it.
  const percent = learning && learning.total > 0 ? learning.percent : null;
  const matsDone = Boolean(learning && learning.total > 0 && learning.completed === learning.total);

  return (
    <>
      {/* Summary */}
      <ul aria-label="Progress summary" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <li className="ui-card flex flex-col gap-2 px-4 py-3">
          <p className="text-xs text-[var(--ui-text-subtle)]">Course materials</p>
          {percent !== null && learning ? (
            <>
              <p className="text-2xl font-semibold text-[var(--ui-text)] tabular-nums">
                {percent}%
                {matsDone && (
                  <span className="ml-2 align-middle text-sm font-medium text-emerald-700 dark:text-emerald-300">
                    complete
                  </span>
                )}
              </p>
              <Bar value={percent} label="Course materials" done={matsDone} size="lg" />
              <p className="text-xs text-[var(--ui-text-subtle)] tabular-nums">
                {learning.completed} of {learning.total} materials
                {p?.applicable && ` · ${metLabel(p)}`}
              </p>
            </>
          ) : (
            <p className="text-sm font-medium text-[var(--ui-text-muted)]">
              No course materials yet
              {p?.applicable && <span className="block text-xs font-normal">{metLabel(p)}</span>}
            </p>
          )}
        </li>
        <li className="ui-card flex flex-col gap-1.5 px-4 py-3">
          <p className="text-xs text-[var(--ui-text-subtle)]">Certification eligibility</p>
          <p>
            <Badge tone={eligibilityTone[headline.tone]} dot>
              {headline.title}
            </Badge>
          </p>
          {headline.detail && (
            <p className="text-xs text-[var(--ui-text-subtle)]">{headline.detail}</p>
          )}
        </li>
        <li className="ui-card flex flex-col gap-0.5 px-4 py-3">
          <p className="text-xs text-[var(--ui-text-subtle)]">Courses completed</p>
          <p className="text-2xl font-semibold text-[var(--ui-text)] tabular-nums">
            {coursesCompleted}
          </p>
          <p className="text-xs text-[var(--ui-text-subtle)]">
            Completed automatically when you finish a course&apos;s materials; practical sessions
            are marked by your trainer
          </p>
        </li>
        <li className="ui-card flex flex-col gap-1.5 px-4 py-3">
          <p className="text-xs text-[var(--ui-text-subtle)]">Assessment</p>
          {next ? (
            <>
              <p>
                <Badge tone={next.status.tone} dot>
                  {next.status.label}
                </Badge>
              </p>
              <p className="text-xs break-words text-[var(--ui-text-muted)]">{next.title}</p>
              <p className="text-xs text-[var(--ui-text-subtle)] tabular-nums">
                <a
                  href={`#${id}-assessments`}
                  className="font-medium text-brand-700 underline underline-offset-4 dark:text-brand-300"
                >
                  See details
                </a>
              </p>
            </>
          ) : (
            <p className="text-sm font-medium text-[var(--ui-text-muted)]">Not available</p>
          )}
        </li>
      </ul>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-6 lg:col-span-2">
          <AssessmentCard id={`${id}-assessments`} slug={s} request={extras?.request ?? null} />
          <RequirementsCard id={`${id}-requirements`} rows={rows} />
        </div>
        <div className="flex min-w-0 flex-col gap-6">
          <EligibilityCard id={`${id}-eligibility`} eligibility={e.eligibility} rows={rows} />
          {certificates.length > 0 && (
            <CertificatesCard id={`${id}-certificates`} slug={s} certificates={certificates} />
          )}
          <HistoryCard
            id={`${id}-history`}
            completions={e.completions}
            requirements={e.requirements}
          />
        </div>
      </div>
    </>
  );
}

// --------------------------------------------------------------------------- requirements

type Group = "learning" | "assessments" | "duration";
// Training hours were removed: old hours requirements are archived and never listed here.
const GROUP_OF: Record<RequirementKind, Group> = {
  min_hours: "learning",
  category_hours: "learning",
  course: "learning",
  module: "learning",
  pass_assessment: "assessments",
  minimum_programme_duration: "duration",
};
const GROUP_TITLES: Record<Group, string> = {
  learning: "Courses and modules",
  assessments: "Assessments",
  duration: "Enrollment duration",
};

interface RequirementRow {
  id: string;
  kind: RequirementKind;
  name: string;
  /** "Required: …" (eligibility values) or "" when the progress line already says it. */
  required: string;
  current: string;
  met: boolean;
  explanation: string;
  /** 0..1 for the enrollment duration; null for done / not done requirements. */
  fraction: number | null;
  /** When a required course / module was completed (its active completion). */
  completedAt: Date | null;
}

/**
 * The requirement lines, from the same sources as before: the database's eligibility checklist
 * when it is consistent, otherwise (no eligibility) the progress calculator's items. On an
 * inconsistent eligibility result there is no checklist at all.
 */
function requirementRows(e: MyEnrollmentProgress): RequirementRow[] | null {
  const completedAt = (r: RequirementInfo | undefined) => {
    if (!r) return null;
    const c = e.completions.find(
      (c) =>
        c.status === "active" &&
        ((r.kind === "module" && c.kind === "module" && c.moduleId === r.module?.id) ||
          (r.kind === "course" && c.kind === "course" && c.courseId === r.course?.id)),
    );
    return c?.recordedAt ?? null;
  };
  if (e.eligibility) {
    if (!e.eligibility.consistent) return null;
    const byId = new Map(e.eligibility.evaluation.items.map((i) => [i.requirementId, i]));
    return eligibilityChecklist(e.eligibility, e.requirements).map((c) => {
      const item = byId.get(c.requirementId);
      const r = e.requirements.find((x) => x.id === c.requirementId);
      const measured = item && c.kind === "minimum_programme_duration" && item.required > 0;
      return {
        id: c.requirementId,
        kind: c.kind,
        name: c.name,
        required: measured ? c.required : "",
        current: c.current,
        met: c.met,
        explanation: c.explanation,
        fraction: measured ? Math.min(item.current / item.required, 1) : null,
        completedAt: c.met ? completedAt(r) : null,
      };
    });
  }
  return e.requirements.map((r) => {
    const item = e.progress?.items.find((i) => i.requirementId === r.id);
    const measured = r.kind === "minimum_programme_duration";
    return {
      id: r.id,
      kind: r.kind,
      name: requirementLabel(r),
      required: "",
      current: requirementStatus(r, item),
      met: Boolean(item?.met),
      explanation: requirementHint(r, item),
      fraction: measured && item ? item.score : null,
      completedAt: item?.met ? completedAt(r) : null,
    };
  });
}

function RequirementsCard({ id, rows }: { id: string; rows: RequirementRow[] | null }) {
  const met = rows?.filter((r) => r.met).length ?? 0;
  const groups = (Object.keys(GROUP_TITLES) as Group[])
    .map((g) => ({ g, items: (rows ?? []).filter((r) => GROUP_OF[r.kind] === g) }))
    .filter((x) => x.items.length > 0);

  return (
    <Card
      id={id}
      title="Credential requirements"
      description="Everything you must complete before you are eligible for certification."
      aside={
        rows && rows.length > 0 ? (
          <Badge tone={met === rows.length ? "success" : "neutral"}>
            {met} of {rows.length} met
          </Badge>
        ) : undefined
      }
    >
      {rows === null ? (
        <p className="px-5 py-4 text-sm text-[var(--ui-text-muted)]">
          The requirement checklist cannot be shown because eligibility could not be confirmed.
        </p>
      ) : rows.length === 0 ? (
        <EmptyState icon="my-progress" title="No requirements configured">
          This program has no requirements yet. They appear here once your training team sets them
          up.
        </EmptyState>
      ) : (
        groups.map(({ g, items }) => (
          <div key={g} className="border-t border-[var(--ui-border)] first:border-t-0">
            <h5 className="bg-[var(--ui-surface-muted)]/50 px-5 py-2 text-xs font-semibold tracking-wide text-[var(--ui-text-muted)] uppercase">
              {GROUP_TITLES[g]}
            </h5>
            <ul className="divide-y divide-[var(--ui-border)]">
              {items.map((r) => (
                <li key={r.id} className="flex items-start gap-3 px-5 py-3.5 text-sm">
                  <MetMark met={r.met} />
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                      <p className="font-medium break-words text-[var(--ui-text)]">{r.name}</p>
                      <span className="shrink-0">
                        {r.met ? (
                          <Badge tone="success">Met</Badge>
                        ) : (
                          <Badge tone="warning">Not met</Badge>
                        )}
                      </span>
                    </div>
                    <p className="text-[var(--ui-text-muted)] tabular-nums">
                      {r.required ? (
                        <>
                          {r.current}{" "}
                          <span className="text-[var(--ui-text-subtle)]">of {r.required}</span>
                        </>
                      ) : (
                        r.current
                      )}
                      {r.completedAt && (
                        <span className="text-[var(--ui-text-subtle)]">
                          {" "}
                          · recorded{" "}
                          <time dateTime={r.completedAt.toISOString()}>
                            {formatDate(r.completedAt)}
                          </time>
                        </span>
                      )}
                    </p>
                    {r.fraction !== null && (
                      <Bar value={r.fraction * 100} label={`${r.name} progress`} done={r.met} />
                    )}
                    {r.explanation && !r.met && (
                      <p className="text-xs text-[var(--ui-text-subtle)]">{r.explanation}</p>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </Card>
  );
}

// --------------------------------------------------------------------------- eligibility

function EligibilityCard({
  id,
  eligibility,
  rows,
}: {
  id: string;
  eligibility: Eligibility | null;
  rows: RequirementRow[] | null;
}) {
  const headline = eligibilityHeadline(eligibility);
  const open = (rows ?? []).filter((r) => !r.met);
  const box = {
    eligible:
      "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-100",
    "not-eligible":
      "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-100",
    unconfirmed:
      "border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/50 dark:text-red-100",
  }[headline.tone];
  return (
    <Card id={id} title="Eligibility">
      <div className="flex flex-col gap-3 px-5 py-4 text-sm">
        <div
          role="status"
          className={`flex items-start gap-3 rounded-control border px-3 py-3 ${box}`}
        >
          <span aria-hidden="true" className="mt-px text-base leading-none font-bold">
            {headline.tone === "eligible" ? "✓" : "!"}
          </span>
          <div className="min-w-0">
            <p className="font-semibold">{headline.title}</p>
            {headline.detail && <p className="mt-0.5">{headline.detail}</p>}
          </div>
        </div>
        {eligibility?.consistent && open.length > 0 && (
          <div>
            <p className="text-xs font-medium text-[var(--ui-text-muted)]">Still to do</p>
            <ul className="mt-1.5 flex flex-col gap-1.5">
              {open.map((r) => (
                <li key={r.id} className="flex items-start gap-2 text-[var(--ui-text)]">
                  <span
                    aria-hidden="true"
                    className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500"
                  />
                  <span className="min-w-0 break-words">{r.name}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {eligibility && (
          <p className="text-xs text-[var(--ui-text-subtle)]">
            Checked by the database each time this page loads. Not a certificate: certificates are
            issued separately by your training team.
          </p>
        )}
      </div>
    </Card>
  );
}

function CertificatesCard({
  id,
  slug,
  certificates,
}: {
  id: string;
  slug: string;
  certificates: CertificateView[];
}) {
  return (
    <Card id={id} title="Certificate">
      <ul className="divide-y divide-[var(--ui-border)]">
        {certificates.map((c) => {
          // Stage 11.7: the learner's own PDF, unless revoked (checked again on download).
          const href = certificateDownloadHref(slug, c, "learner");
          return (
            <li key={c.number} className="flex flex-col gap-2 px-5 py-4 text-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <span className="min-w-0">
                  <span className="block font-medium break-words text-[var(--ui-text)]">
                    {c.title}
                  </span>
                  <span className="block font-mono text-xs break-all text-[var(--ui-text-subtle)]">
                    {c.number}
                  </span>
                </span>
                <StateBadge state={displayState(c)} />
              </div>
              <p className="text-xs text-[var(--ui-text-subtle)]">
                Issued {formatDate(c.issuedAt)}
                {c.state !== "revoked" ? ` · ${remainingText(c)}` : ""}
                {c.revokedAt ? ` · Revoked ${formatDate(c.revokedAt)}` : ""}
              </p>
              {href && (
                // Plain <a>: the route handler redirects to a short-lived file link (no prefetch).
                <a
                  href={href}
                  className="ui-btn ui-btn-secondary min-h-8 self-start px-2.5 text-xs"
                >
                  Download PDF<span className="sr-only"> of certificate {c.number}</span>
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

// --------------------------------------------------------------------------- assessment

/** Stage 13: the trainer's assessment - where the learner is and a link to act on it. */
function AssessmentCard({
  id,
  slug,
  request: r,
}: {
  id: string;
  slug: string;
  request: MyRequestState | null;
}) {
  const next = nextAssessment(r ? { request: r, certificates: [] } : undefined);
  const latest = r?.latest ?? null;
  const marks = latest ? marksText(latest) : null;
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className="ui-card scroll-mt-24 overflow-hidden"
    >
      <div className="border-b border-[var(--ui-border)] px-5 py-4">
        <h4 id={`${id}-title`} className="font-semibold text-[var(--ui-text)]">
          Trainer assessment
        </h4>
        <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
          Your trainer writes the questions; you answer them in the app; your trainer marks them.
        </p>
      </div>
      <div className="flex flex-col gap-3 px-5 py-4 text-sm">
        {next ? (
          <>
            <p>
              <Badge tone={next.status.tone} dot>
                {next.status.label}
              </Badge>
            </p>
            <p className="text-[var(--ui-text-muted)]">{next.status.hint}</p>
            {marks && (
              <p className="text-[var(--ui-text-muted)] tabular-nums">Latest result: {marks}</p>
            )}
            <div className="flex flex-wrap gap-2">
              {latest && (
                <Link href={`/org/${slug}/my-assessments/${latest.id}`} className={linkButton}>
                  {latest.status === "questions_sent"
                    ? "Answer the questions"
                    : "Open your assessment"}
                </Link>
              )}
              {r && learnerAssessmentStep(r) === "can_ask" && (
                <Link href={`/org/${slug}/my-training`} className={linkButton}>
                  Ask for assessment on My training
                </Link>
              )}
            </div>
          </>
        ) : (
          <p className="text-[var(--ui-text-muted)]">Not available for this enrollment.</p>
        )}
      </div>
    </section>
  );
}

// --------------------------------------------------------------------------- history

function HistoryCard({
  id,
  completions,
  requirements,
}: {
  id: string;
  completions: CompletionRecord[];
  requirements: RequirementInfo[];
}) {
  return (
    <Card
      id={id}
      title="Completion history"
      description="Course and module completions - automatic when you finish the materials, or recorded by your trainers."
    >
      {completions.length === 0 ? (
        <p className="px-5 py-4 text-sm text-[var(--ui-text-muted)]">
          No completion events are available yet.
        </p>
      ) : (
        <ol className="flex flex-col px-5 py-4">
          {completions.map((c, i) => {
            const revoked = c.status === "revoked";
            return (
              <li key={c.id} className="relative flex gap-3 pb-4 last:pb-0">
                {i < completions.length - 1 && (
                  <span
                    aria-hidden="true"
                    className="absolute top-4 bottom-0 left-[0.3rem] w-px bg-[var(--ui-border)]"
                  />
                )}
                <span
                  aria-hidden="true"
                  className={`relative mt-1.5 size-2.5 shrink-0 rounded-full ring-2 ring-[var(--ui-surface)] ${
                    revoked ? "bg-slate-400" : "bg-emerald-500"
                  }`}
                />
                <div className="min-w-0 text-sm">
                  <p className="flex flex-wrap items-center gap-2">
                    <span
                      className={`break-words ${revoked ? "text-[var(--ui-text-subtle)] line-through" : "text-[var(--ui-text)]"}`}
                    >
                      {completionTarget(c, requirements)}
                    </span>
                    {revoked ? (
                      <Badge tone="neutral">Revoked</Badge>
                    ) : (
                      <Badge tone="success">Completed</Badge>
                    )}
                  </p>
                  <p className="text-xs text-[var(--ui-text-subtle)] tabular-nums">
                    Recorded {formatDate(c.recordedAt)}
                    {c.revokedAt && ` · revoked ${formatDate(c.revokedAt)}`}
                  </p>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}
