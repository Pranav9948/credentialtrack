import Link from "next/link";
import { OrgNav } from "@/components/org-nav";
import type { MemberRole } from "@/server/authz/permissions";
import type { MyEnrollment } from "@/server/training/enrollments";
import type { ProgramGroup } from "@/server/training/material-progress";
import { Badge } from "@/components/badges";
import { EmptyState } from "../_training/detail-ui";
import type { AssessmentRequestStatus } from "@/server/db/schema";
import { requestAssessmentAction } from "../_training/actions";
import { RequestAssessmentButton } from "../_training/assessment-request-forms";
import {
  requestStatusInfo,
  type LearnerAssessmentStep,
} from "../_training/assessment-request-format";
import { PercentText, ProgressBar, nextMaterial } from "./materials-ui";

/**
 * A learner's own training (Stage 12.12). Display only: the programs the learner is enrolled in,
 * with their progress through the course materials (app.my_materials). Training hours are retired:
 * learners no longer log hours. Courses complete automatically when all their materials are
 * completed; the learner then asks for the trainer's assessment (Stage 13).
 */

const STEPS = [
  {
    title: "Study the materials",
    text: "Open and read each file, then press Mark as done; watch each video to the end.",
  },
  {
    title: "Courses complete",
    text: "A course is completed automatically when all its materials are done.",
  },
  {
    title: "Take the assessment",
    text: "Ask for your assessment. Your trainer sends questions; you answer them in the app.",
  },
  {
    title: "Get your certificate",
    text: "When you pass, your certificate is ready to download in My certificates.",
  },
];

/** The trainer's assessment of one program for this learner (page.tsx). */
export interface ProgramAssessment {
  enrollmentId: string;
  step: LearnerAssessmentStep;
  /** The latest request, if any. */
  latest: { id: string; status: AssessmentRequestStatus; marks: string | null } | null;
}

export function MyTrainingView({
  slug: s,
  orgName,
  role,
  enrollments,
  programs,
  assessments = {},
}: {
  slug: string;
  orgName: string;
  role: MemberRole;
  enrollments: MyEnrollment[];
  /** The learner's visible materials with their progress, grouped (app.my_materials). */
  programs: ProgramGroup[];
  /** Program id -> the learner's trainer assessment for it. */
  assessments?: Record<string, ProgramAssessment>;
}) {
  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={orgName} role={role} current="my-training" />

      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="max-w-2xl min-w-0">
          <h2 className="text-2xl font-semibold tracking-tight text-[var(--ui-text)]">
            My training
          </h2>
          <p className="mt-1.5 text-sm text-[var(--ui-text-muted)]">
            Choose a program and work through its course materials in order.
          </p>
        </div>
        <Link
          href={`/org/${s}/my-progress`}
          className="ui-btn ui-btn-secondary min-h-10 shrink-0 text-sm"
        >
          See your progress <span aria-hidden="true">→</span>
        </Link>
      </div>

      <section aria-labelledby="how-title" className="ui-card px-5 py-4">
        <h3 id="how-title" className="text-sm font-semibold text-[var(--ui-text)]">
          How your training works
        </h3>
        <ol className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {STEPS.map((step, i) => (
            <li key={step.title} className="flex gap-3">
              <span
                aria-hidden="true"
                className="flex size-7 shrink-0 items-center justify-center rounded-full bg-brand-600 text-sm font-semibold text-white dark:bg-brand-400 dark:text-brand-950"
              >
                {i + 1}
              </span>
              <span className="min-w-0 text-sm">
                <span className="block font-medium text-[var(--ui-text)]">{step.title}</span>
                <span className="block text-[var(--ui-text-muted)]">{step.text}</span>
              </span>
            </li>
          ))}
        </ol>
      </section>

      <YourPrograms slug={s} programs={programs} items={enrollments} assessments={assessments} />
    </div>
  );
}

// ---------------------------------------------------------------------------- programs

/**
 * Stage 12.11: one card per program - the learner's progress through its course materials and a
 * link to the program page (materials course by course, in order). Programs the learner is
 * enrolled in without materials yet are listed too.
 */
function YourPrograms({
  slug,
  programs,
  items,
  assessments,
}: {
  slug: string;
  programs: ProgramGroup[];
  items: MyEnrollment[];
  assessments: Record<string, ProgramAssessment>;
}) {
  const cards: {
    id: string;
    name: string;
    group: ProgramGroup | null;
    cohorts: MyEnrollment[];
  }[] = programs.map((p) => ({ id: p.programId, name: p.programName, group: p, cohorts: [] }));
  for (const e of items) {
    if (!e.program || e.status === "withdrawn") continue;
    let card = cards.find((c) => c.id === e.program!.id);
    if (!card) {
      card = { id: e.program.id, name: e.program.name, group: null, cohorts: [] };
      cards.push(card);
    }
    card.cohorts.push(e);
  }

  return (
    <section
      id="materials"
      aria-labelledby="programs-title"
      className="flex scroll-mt-24 flex-col gap-4"
    >
      <div>
        <h3 id="programs-title" className="text-lg font-semibold text-[var(--ui-text)]">
          Your programs
        </h3>
        <p className="mt-0.5 text-sm text-[var(--ui-text-muted)]">
          Open a program to see its course materials in order and track what you have completed.
        </p>
      </div>
      {cards.length === 0 ? (
        <div className="ui-card">
          <EmptyState icon="my-report" title="No programs yet">
            Once a coordinator enrolls you in a program, it appears here with its course materials.
          </EmptyState>
        </div>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {cards.map((c) => (
            <ProgramCard key={c.id} slug={slug} {...c} assessment={assessments[c.id] ?? null} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ProgramCard({
  slug,
  id,
  name,
  group,
  cohorts,
  assessment,
}: {
  slug: string;
  id: string;
  name: string;
  group: ProgramGroup | null;
  cohorts: MyEnrollment[];
  assessment: ProgramAssessment | null;
}) {
  const next = group ? nextMaterial(group.items) : null;
  const done = group !== null && group.progress.completed === group.progress.total;
  const titleId = `program-${id}`;
  return (
    <li className="ui-card flex flex-col gap-4 p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h4 id={titleId} className="text-base font-semibold break-words text-[var(--ui-text)]">
            {name}
          </h4>
          {cohorts.length > 0 && (
            <p className="mt-0.5 text-sm break-words text-[var(--ui-text-muted)]">
              {cohorts.map((e) => e.cohort?.name ?? "Cohort").join(", ")}
            </p>
          )}
        </div>
        {group && (
          <p className="shrink-0 text-2xl">
            <PercentText progress={group.progress} />
          </p>
        )}
      </div>

      {group ? (
        <>
          <div className="flex flex-col gap-2">
            <ProgressBar progress={group.progress} label={`${name} progress`} />
            <p className="text-sm text-[var(--ui-text-muted)]">
              <span className="font-medium text-[var(--ui-text)] tabular-nums">
                {group.progress.completed} of {group.progress.total}
              </span>{" "}
              materials completed · {group.courses.length}{" "}
              {group.courses.length === 1 ? "course" : "courses"}
            </p>
          </div>
          <p className="rounded-control bg-[var(--ui-surface-muted)]/60 px-3 py-2 text-sm break-words text-[var(--ui-text-muted)]">
            {next ? (
              <>
                <span className="font-medium text-[var(--ui-text)]">Next up:</span> {next.title}
                <span className="text-[var(--ui-text-subtle)]"> · {next.courseName}</span>
              </>
            ) : (
              <span className="font-medium text-emerald-700 dark:text-emerald-400">
                All materials completed - well done!
              </span>
            )}
          </p>
        </>
      ) : (
        <p className="text-sm text-[var(--ui-text-muted)]">
          No materials yet. They appear here once your trainers add them.
        </p>
      )}

      {assessment && <AssessmentBox slug={slug} assessment={assessment} />}

      <Link
        href={`/org/${slug}/my-training/programs/${id}`}
        aria-describedby={titleId}
        className={`ui-btn ${group && !done ? "ui-btn-primary" : "ui-btn-secondary"} mt-auto min-h-10 self-start text-sm`}
      >
        {!group
          ? "View program"
          : done
            ? "Review materials"
            : group.progress.completed === 0
              ? "Start learning"
              : "Continue learning"}
        <span aria-hidden="true">→</span>
      </Link>
    </li>
  );
}

/** Stage 13: where the learner is with the trainer's assessment, and what to do next. */
function AssessmentBox({ slug, assessment: a }: { slug: string; assessment: ProgramAssessment }) {
  const link = (href: string, text: string, primary = false) => (
    <Link
      href={href}
      className={`ui-btn ${primary ? "ui-btn-primary" : "ui-btn-secondary"} min-h-9 self-start text-sm`}
    >
      {text} <span aria-hidden="true">→</span>
    </Link>
  );
  const info = a.latest ? requestStatusInfo(a.latest.status, "learner") : null;
  return (
    <div className="flex flex-col gap-2 rounded-control border border-[var(--ui-border)] px-3 py-3">
      <p className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold tracking-wide text-[var(--ui-text-subtle)] uppercase">
          Assessment
        </span>
        {a.step === "locked" && (
          <Badge tone="neutral" dot>
            Finish your courses first
          </Badge>
        )}
        {a.step === "can_ask" && (
          <Badge tone="brand" dot>
            {a.latest?.status === "failed" ? "Not passed - ask again" : "Ready to ask"}
          </Badge>
        )}
        {(a.step === "open" || a.step === "passed") && info && (
          <Badge tone={info.tone} dot>
            {info.label}
          </Badge>
        )}
      </p>
      {a.step === "locked" && (
        <p className="text-sm text-[var(--ui-text-muted)]">
          When every course is complete you can ask your trainer for your assessment.
        </p>
      )}
      {a.step === "can_ask" && (
        <>
          <p className="text-sm text-[var(--ui-text-muted)]">
            {a.latest?.status === "failed"
              ? `Your last result: ${a.latest.marks ?? "not passed"}. You can ask for a new assessment.`
              : "All your courses are complete. Ask for your assessment - your trainer will send you the questions."}
          </p>
          <RequestAssessmentButton
            action={requestAssessmentAction.bind(null, slug, a.enrollmentId)}
          />
        </>
      )}
      {a.step === "open" && a.latest && info && (
        <>
          <p className="text-sm text-[var(--ui-text-muted)]">{info.hint}</p>
          {a.latest.status === "questions_sent"
            ? link(`/org/${slug}/my-assessments/${a.latest.id}`, "Answer the questions", true)
            : link(`/org/${slug}/my-assessments/${a.latest.id}`, "Open your assessment")}
        </>
      )}
      {a.step === "passed" && (
        <>
          <p className="text-sm text-[var(--ui-text-muted)]">
            You passed{a.latest?.marks ? ` (${a.latest.marks})` : ""}. Your certificate is in My
            certificates.
          </p>
          <div className="flex flex-wrap gap-2">
            {link(`/org/${slug}/my-certificates`, "My certificates", true)}
            {a.latest && link(`/org/${slug}/my-assessments/${a.latest.id}`, "See your result")}
          </div>
        </>
      )}
    </div>
  );
}
