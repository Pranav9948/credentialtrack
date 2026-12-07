import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { EXPORT_LIMITS } from "@/lib/report-exports/model";
import { requireOrgPermission } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { listEnrollmentAssessments } from "@/server/training/assessment-attempts";
import {
  listCertificateRevocations,
  listEnrollmentCertificates,
} from "@/server/training/certificates";
import { getEnrollmentProgress } from "@/server/training/progress";
import { listCohortTrainers } from "@/server/training/trainers";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { createEvidencePackAction } from "../../../reports/export-actions";
import { ActionForm } from "../../../_training/action-form";
import { StaffAssessments } from "../../../_training/assessment-ui";
import {
  issueCertificateAction,
  revokeCertificateAction,
  recordCompletionAction,
  revokeCompletionAction,
} from "../../../_training/actions";
import { certificateDownloadHref, issueOption } from "../../../_training/certificate-format";
import {
  CertificateList,
  RevocationDetails,
  RevokeCertificateForm,
} from "../../../_training/certificate-ui";
import { EligibilityPanel } from "../../../_training/eligibility-ui";
import { canRecordCompletions, requirementLabel } from "../../../_training/progress-format";
import {
  CompletionHistory,
  HoursSummary,
  ProgressBar,
  RequirementChecklist,
} from "../../../_training/progress-ui";
import { Badge, Section, orNotFound } from "../../../_training/ui";

export const metadata = { title: "Learner progress" };

/**
 * One learner's progress (Stage 8.6). Staff only (enrollments:view). "Mark complete" / "Revoke"
 * use the Stage 8.3 actions; the buttons only appear for owner/admin/coordinator and ASSIGNED
 * trainers (decision C) on active enrollments - the server checks everything again.
 */
export default function LearnerProgressPage({
  params,
}: PageProps<"/org/[slug]/enrollments/[enrollmentId]/progress">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading progress…</p>}>
        <LearnerProgress params={params} />
      </Suspense>
    </main>
  );
}

async function LearnerProgress({
  params,
}: {
  params: Promise<{ slug: string; enrollmentId: string }>;
}) {
  const { slug, enrollmentId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.learnerProgress,
    `/org/${slug}/enrollments/${enrollmentId}/progress`,
  );
  const p = await orNotFound(getEnrollmentProgress(access, enrollmentId));
  const s = access.org.slug;
  const { enrollment } = p;

  const isAssignedTrainer =
    access.role === "assessor" &&
    (await listCohortTrainers(access, p.cohort.id)).some((t) => t.userId === access.user.id);
  const canRecord =
    enrollment.status === "active" && canRecordCompletions(access.role, isAssignedTrainer);
  // Stage 11.3: assessments use the same rule as completions (managers or ASSIGNED trainers on an
  // active enrollment); only managers (cohorts:manage) void. The database checks both again.
  const assessments = await listEnrollmentAssessments(access, enrollmentId);
  const canVoid = hasPermission(access.role, "cohorts:manage");
  // Stage 11.6: certificates. The button is shown only to staff who may issue, for a confirmed
  // eligible enrollment without a valid certificate; app.issue_certificate decides again.
  const certificates = await listEnrollmentCertificates(access, enrollmentId);
  const issue = issueOption(
    hasPermission(access.role, "certificates:issue"),
    p.eligibility,
    certificates,
  );
  // Stage 11.7: managers (owner/admin/coordinator) may download any certificate PDF; assessors
  // none. The download route asks the database again.
  const viewer = hasPermission(access.role, "certificates:issue") ? "manager" : "other";
  // Stage 11.9: managers revoke (with a reason) and see who revoked, when and why; others get
  // an empty map and no form. app.revoke_certificate decides again.
  const canRevoke = viewer === "manager";
  const revocations = await listCertificateRevocations(access, enrollmentId);
  // Required courses/modules not met yet: candidates for "Mark complete".
  const open = p.requirements.filter(
    (r) =>
      // Only courses and modules can be marked complete (hours, assessments and duration
      // are met from their own records).
      (r.kind === "course" || r.kind === "module") &&
      !enrollment.progress.items.find((i) => i.requirementId === r.id)?.met,
  );

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="cohorts" />

      <div>
        <Link
          href={`/org/${s}/cohorts/${p.cohort.id}/progress`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← {p.cohort.name} progress
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          {enrollment.learner ? enrollment.learner.name || "(no name)" : "(former member)"}{" "}
          <Badge>{enrollment.status}</Badge>
        </h2>
        {enrollment.learner?.email && (
          <p className="text-sm text-zinc-500">{enrollment.learner.email}</p>
        )}
        <p className="text-xs text-zinc-500">Progress only - not a credential decision.</p>
      </div>

      <Section title="Progress">
        <ProgressBar progress={enrollment.progress} />
        <HoursSummary {...enrollment.hours} />
        <Link
          href={`/org/${s}/enrollments/${enrollment.enrollmentId}/hours`}
          className="text-sm underline"
        >
          Approved hours ledger →
        </Link>
      </Section>

      {/* Stage 11.5: PostgreSQL's eligibility decision with the per-requirement checklist. */}
      <Section title="Eligibility">
        {p.eligibility ? (
          <EligibilityPanel eligibility={p.eligibility} requirements={p.requirements} />
        ) : (
          <RequirementChecklist requirements={p.requirements} progress={enrollment.progress} />
        )}
      </Section>

      <Section title="Certificate">
        <CertificateList
          certificates={certificates}
          downloadHref={(c) => certificateDownloadHref(s, c, viewer)}
          details={(c) => {
            const revocation = revocations.get(c.id);
            if (revocation) return <RevocationDetails revocation={revocation} />;
            if (canRevoke && c.state !== "revoked") {
              return (
                <RevokeCertificateForm
                  certificate={c}
                  action={revokeCertificateAction.bind(null, s, c.id)}
                />
              );
            }
            return null;
          }}
        />
        {issue.show ? (
          <ActionForm
            action={issueCertificateAction.bind(null, s, enrollment.enrollmentId)}
            submitLabel="Issue certificate"
            confirmText="Issue the certificate now? Eligibility is checked again by the database."
            lockAfterSuccess
          />
        ) : (
          issue.note && <p className="text-sm text-zinc-500">{issue.note}</p>
        )}
      </Section>

      {canRecord && open.length > 0 && (
        <Section title="Mark as completed">
          <ul className="flex flex-col gap-2">
            {open.map((r) => (
              <li key={r.id}>
                <ActionForm
                  action={recordCompletionAction.bind(null, s, enrollment.enrollmentId)}
                  submitLabel={`Mark complete: ${requirementLabel(r).replace(/^Complete /, "")}`}
                  variant="subtle"
                  className="flex flex-wrap items-center gap-2"
                >
                  <input type="hidden" name="kind" value={r.kind} />
                  {r.kind === "course" ? (
                    <input type="hidden" name="courseId" value={r.course?.id ?? ""} />
                  ) : (
                    <input type="hidden" name="moduleId" value={r.module?.id ?? ""} />
                  )}
                </ActionForm>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {enrollment.status === "active" && !canRecord && access.role === "assessor" && (
        <p className="text-sm text-zinc-500">
          Only assigned trainers of this cohort can record or revoke completions.
        </p>
      )}

      <Section title="Assessments">
        <StaffAssessments
          slug={s}
          enrollmentId={enrollment.enrollmentId}
          assessments={assessments}
          canRecord={canRecord}
          canVoid={canVoid}
        />
      </Section>

      {/* Stage 12.8: evidence pack (owner/admin/coordinator - reports:view; checked again). */}
      {hasPermission(access.role, "reports:view") && (
        <Section title="Evidence pack">
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            A ZIP file with this learner&apos;s summary (PDF), approved hours, assessment attempts
            and course completions (CSV), the certificate PDF when there is one that is not revoked,
            and a manifest. It is created in the background; you can download it from My exports for{" "}
            {EXPORT_LIMITS.retentionDays} days. Only you can download it.
          </p>
          <ActionForm
            action={createEvidencePackAction.bind(null, s, enrollment.enrollmentId)}
            submitLabel="Create evidence pack"
            variant="subtle"
          />
        </Section>
      )}

      <Section title="Completion history">
        <CompletionHistory
          completions={p.completions}
          requirements={p.requirements}
          showNotes
          actions={
            canRecord
              ? (c) => (
                  <ActionForm
                    action={revokeCompletionAction.bind(null, s, c.id)}
                    submitLabel="Revoke"
                    variant="danger"
                    confirmText="Revoke this completion? It stays in the history."
                  />
                )
              : undefined
          }
        />
      </Section>
    </div>
  );
}
