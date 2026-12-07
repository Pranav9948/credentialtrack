import "server-only";
import { sql } from "drizzle-orm";
import { formatMinutes } from "@/app/org/[slug]/_training/format";
import { HOUR_CATEGORY_LABELS } from "@/app/org/[slug]/_training/hours-format";
import {
  ASSESSMENT_STATUS_LABELS,
  ELIGIBILITY_LABELS,
  ENROLLMENT_STATUS_LABELS,
  LEARNER_CERTIFICATE_LABELS,
  learnerLabel,
} from "@/app/org/[slug]/_training/report-format";
import { CsvBuilder, type CsvValue } from "@/lib/report-exports/csv";
import {
  ExportBuildError,
  ExportStorageError,
  type BuiltFile,
  type ClaimedExport,
} from "@/lib/report-exports/worker";
import type { OrgAccess } from "@/server/authz/org-access";
import { MEMBER_ROLES, hasPermission } from "@/server/authz/permissions";
import { withDbContext, withDbSnapshot } from "@/server/db/context";
import { auditEvents, type MemberRole } from "@/server/db/schema";
import { AppError, ForbiddenError, NotFoundError } from "@/server/errors";
import type { FileStorage } from "@/server/storage/file-storage";
import { isStorageKey } from "@/server/storage/keys";
import { listEnrollmentAssessments, listMyAttempts } from "@/server/training/assessment-attempts";
import {
  listEnrollmentCertificates,
  listMyCertificates,
  type CertificateView,
} from "@/server/training/certificates";
import { dbContext, idParam } from "@/server/training/common";
import {
  getEnrollmentHourLedger,
  getMyHourLedgers,
  type LedgerTotals,
} from "@/server/training/ledger";
import {
  getEnrollmentProgress,
  getMyProgress,
  type CompletionRecord,
  type RequirementInfo,
} from "@/server/training/progress";
import { getMyReport, toLearnerItem, type MyReportItem } from "@/server/training/reports";
import { readReportRows } from "./csv-reports";
import { A4_LANDSCAPE, PDF_LIMITS, ReportPdfWriter, type PdfColumn } from "./pdf-document";
import {
  EVIDENCE_PACK_LIMITS,
  ZIP_CONTENT_TYPE,
  describeFiles,
  sha256Hex,
  zipPackFiles,
  type EvidencePackLimits,
  type ManifestFile,
  type PackFile,
} from "./evidence-zip";

/**
 * EVIDENCE PACKS (Stage 12.8; design §7, §10, §14, §18): ONE enrollment's training record as a
 * ZIP, built in the background by the shared export worker (claimed, built AS THE REQUESTER,
 * checked, stored, retried and expired exactly like CSV/PDF exports).
 *
 *   evidence-pack/learner-summary.pdf          the 12.7 PDF writer: learner, program, cohort,
 *                                              status, hours, requirements, assessments,
 *                                              eligibility (PostgreSQL's decision), certificate
 *   evidence-pack/approved-training-hours.csv  APPROVED hours only, with the activity description
 *   evidence-pack/assessment-attempts.csv      every attempt; voided ones marked "voided"
 *   evidence-pack/course-completions.csv       every completion; revoked ones marked "revoked"
 *   evidence-pack/certificate.pdf              the stored certificate document, when the
 *                                              enrollment has a certificate that is NOT revoked
 *                                              (valid or expired) and its bytes match the
 *                                              recorded SHA-256 and size
 *   evidence-pack/manifest.json                what is in the pack (see buildManifest)
 *
 * DATA: only the existing loaders, as the requester - staff (owner/admin/coordinator, scope
 * "organization"): the staff progress, ledger, assessment and certificate loaders and the
 * learner-progress report row; the learner (scope "own"): their own loaders (app.my_report,
 * own ledger, app.my_assessment_attempts, own certificates). RLS and the trusted functions decide
 * again on every read; nothing is calculated here (eligibility, totals and states come from the
 * database or the shared calculators). Never in any file: emails, internal ids, assessor or
 * review notes, void or revocation reasons, recorder/reviewer identities, verification codes,
 * storage keys or audit data.
 *
 * SNAPSHOT: all the loaders run inside ONE read-only REPEATABLE READ transaction as the requester
 * (withDbSnapshot), so the files agree with each other. The certificate document step runs
 * afterwards in its own transaction (it may have to record a first-download document) and checks
 * access again.
 */

export const EVIDENCE_FILES = {
  summary: "evidence-pack/learner-summary.pdf",
  hours: "evidence-pack/approved-training-hours.csv",
  attempts: "evidence-pack/assessment-attempts.csv",
  completions: "evidence-pack/course-completions.csv",
  certificate: "evidence-pack/certificate.pdf",
  manifest: "evidence-pack/manifest.json",
} as const;

export const MANIFEST_FORMAT = "credentialtrack-evidence-pack";
export const MANIFEST_VERSION = 1;

const STAFF_ROLES: readonly MemberRole[] = ["owner", "admin", "coordinator"];

// ----------------------------------------------------------------------------- the data

export interface EvidenceSummary {
  enrollmentStatus: string;
  enrolledOn: string | null;
  completedOn: string | null;
  withdrawnOn: string | null;
  requiredMinutes: number;
  approvedMinutes: number;
  pendingMinutes: number;
  requirementsMet: number;
  requirementsTotal: number;
  assessmentsPassed: number;
  assessmentsRequired: number;
  assessmentStatus: string;
  eligibilityStatus: string;
  certificateNumber: string | null;
  certificateStatus: string;
  certificateExpiresOn: string | null;
}

export interface EvidenceHour {
  activityDate: string;
  category: string;
  minutes: number;
  description: string;
  approvedAt: Date | null;
}

export interface EvidenceAttempt {
  assessmentTitle: string;
  attemptNumber: number;
  recordedAt: Date;
  totalPoints: number;
  possiblePoints: number;
  scorePercent: number;
  passed: boolean;
  status: string;
}

export interface EvidenceCompletion {
  item: string;
  kind: string;
  status: string;
  recordedAt: Date;
  revokedAt: Date | null;
}

export interface EvidenceData {
  organizationName: string;
  /** Display name (never the email); "Former member" when no longer visible. */
  learnerName: string;
  programName: string;
  cohortName: string;
  summary: EvidenceSummary;
  hours: EvidenceHour[];
  hourTotals: LedgerTotals;
  attempts: EvidenceAttempt[];
  completions: EvidenceCompletion[];
  /** The certificate for the pack: newest NOT revoked; else newest (revoked) for the manifest. */
  certificate: CertificateView | null;
}

/** The requester as the existing loaders expect it (only the ids and the role are used). */
function loaderActor(job: ClaimedExport, role: MemberRole): OrgAccess {
  return {
    user: { id: job.requestedByUserId, sub: "", email: "", name: "" },
    org: { id: job.organizationId, slug: "", name: "" },
    role,
  };
}

/** Lost access (or an enrollment that is not visible any more) -> permission_lost. */
function accessError(error: unknown): unknown {
  if (error instanceof ForbiddenError || error instanceof NotFoundError) {
    return new ExportBuildError("permission_lost", { cause: error });
  }
  return error;
}

/** Same wording as the progress screens: "Course: Anatomy", "Module: Suturing". */
export function completionItem(
  c: Pick<CompletionRecord, "kind" | "courseId" | "moduleId">,
  requirements: readonly RequirementInfo[],
): string {
  if (c.kind === "module") {
    const req = requirements.find((r) => r.module?.id === c.moduleId);
    return req?.module?.name ? `Module: ${req.module.name}` : "Module (no longer required)";
  }
  const req = requirements.find((r) => r.kind === "course" && r.course?.id === c.courseId);
  return req?.course?.name ? `Course: ${req.course.name}` : "Course (no longer required)";
}

const toCompletions = (
  completions: readonly CompletionRecord[],
  requirements: readonly RequirementInfo[],
): EvidenceCompletion[] =>
  completions.map((c) => ({
    item: completionItem(c, requirements),
    kind: c.kind,
    status: c.status,
    recordedAt: c.recordedAt,
    revokedAt: c.revokedAt,
  }));

/** Newest certificate that is not revoked; otherwise the newest one (shown as revoked). */
export function packCertificate(list: readonly CertificateView[]): CertificateView | null {
  const sorted = [...list].sort((a, b) => b.issuedAt.getTime() - a.issuedAt.getTime());
  return sorted.find((c) => c.state !== "revoked") ?? sorted[0] ?? null;
}

const summaryOf = (r: MyReportItem): EvidenceSummary => ({
  enrollmentStatus: r.enrollmentStatus,
  enrolledOn: r.enrolledOn,
  completedOn: r.completedOn,
  withdrawnOn: r.withdrawnOn,
  requiredMinutes: r.requiredMinutes,
  approvedMinutes: r.approvedMinutes,
  pendingMinutes: r.pendingMinutes,
  requirementsMet: r.requirementsMet,
  requirementsTotal: r.requirementsTotal,
  assessmentsPassed: r.assessmentsPassed,
  assessmentsRequired: r.assessmentsRequired,
  assessmentStatus: r.assessmentStatus,
  eligibilityStatus: r.eligibilityStatus,
  certificateNumber: r.certificateNumber,
  certificateStatus: r.certificateStatus,
  certificateExpiresOn: r.certificateExpiresOn,
});

async function organizationName(actor: OrgAccess): Promise<string> {
  const rows = await withDbContext(dbContext(actor), (tx) =>
    tx.execute<{ name: string }>(
      sql`SELECT o.name FROM public.organizations o WHERE o.id = ${actor.org.id}::uuid`,
    ),
  );
  const name = rows.rows[0]?.name;
  if (!name) throw new ExportBuildError("permission_lost");
  return name;
}

/** Staff (scope "organization"): any enrollment of the organization. */
async function loadForStaff(
  actor: OrgAccess,
  enrollmentId: string,
  signal: AbortSignal,
): Promise<EvidenceData> {
  const ledger = await getEnrollmentHourLedger(actor, enrollmentId);
  let reportRow: ReturnType<typeof toLearnerItem> | null = null;
  await readReportRows(
    actor,
    "learners",
    { program: ledger.program.id, cohort: ledger.cohort.id },
    {
      row: (r) => {
        if (r.enrollment_id === enrollmentId) reportRow = toLearnerItem(r);
      },
    },
    { signal },
  );
  const summaryRow = reportRow as ReturnType<typeof toLearnerItem> | null;
  if (!summaryRow) throw new ExportBuildError("permission_lost");
  const assessments = await listEnrollmentAssessments(actor, enrollmentId);
  const progress = await getEnrollmentProgress(actor, enrollmentId);
  const certificates = await listEnrollmentCertificates(actor, enrollmentId);
  return {
    organizationName: await organizationName(actor),
    learnerName: learnerLabel(summaryRow.learnerName),
    programName: summaryRow.programName,
    cohortName: summaryRow.cohortName,
    summary: summaryOf(summaryRow),
    hours: ledger.entries.map((e) => ({
      activityDate: e.activityDate,
      category: e.category,
      minutes: e.minutes,
      description: e.description,
      approvedAt: e.reviewedAt,
    })),
    hourTotals: ledger.totals,
    attempts: assessments.flatMap((a) =>
      a.attempts.map((t) => ({
        assessmentTitle: a.title,
        attemptNumber: t.attemptNumber,
        recordedAt: t.recordedAt,
        totalPoints: t.totalPoints,
        possiblePoints: t.possiblePoints,
        scorePercent: t.scorePercent,
        passed: t.passed,
        status: t.status,
      })),
    ),
    completions: toCompletions(progress.completions, progress.requirements),
    certificate: packCertificate(certificates),
  };
}

/** The learner (scope "own"): their OWN enrollment, through the learner-only loaders. */
async function loadForLearner(actor: OrgAccess, enrollmentId: string): Promise<EvidenceData> {
  const report = (await getMyReport(actor)).find((r) => r.enrollmentId === enrollmentId);
  const ledger = (await getMyHourLedgers(actor)).find((l) => l.enrollmentId === enrollmentId);
  const progress = (await getMyProgress(actor)).enrollments.find(
    (e) => e.enrollmentId === enrollmentId,
  );
  if (!report || !ledger?.available || !progress?.available) {
    throw new ExportBuildError("permission_lost");
  }
  const attempts = await listMyAttempts(actor, enrollmentId);
  const certificates = await listMyCertificates(actor, enrollmentId);
  const self = await withDbContext(dbContext(actor), (tx) =>
    tx.execute<{ name: string | null }>(
      sql`SELECT u.name FROM public.users u WHERE u.id = ${actor.user.id}::uuid`,
    ),
  );
  return {
    organizationName: await organizationName(actor),
    learnerName: learnerLabel(self.rows[0]?.name ?? null),
    programName: report.programName,
    cohortName: report.cohortName,
    summary: summaryOf(report),
    hours: ledger.entries.map((e) => ({
      activityDate: e.activityDate,
      category: e.category,
      minutes: e.minutes,
      description: e.description,
      approvedAt: e.reviewedAt,
    })),
    hourTotals: ledger.totals,
    attempts: attempts.map((t) => ({
      assessmentTitle: t.assessmentTitle,
      attemptNumber: t.attemptNumber,
      recordedAt: t.recordedAt,
      totalPoints: t.totalPoints,
      possiblePoints: t.possiblePoints,
      scorePercent: t.scorePercent,
      passed: t.passed,
      status: t.status,
    })),
    completions: toCompletions(progress.completions, progress.requirements),
    certificate: packCertificate(certificates),
  };
}

/**
 * Checks the job (never trusting anything but the database's claim: requester, CURRENT role,
 * organization, scope, enrollment) and loads the data as the requester.
 */
export async function loadEvidenceData(
  job: ClaimedExport,
  signal: AbortSignal,
): Promise<{ data: EvidenceData; actor: OrgAccess }> {
  if (
    job.reportType !== "evidence_pack" ||
    job.format !== "zip" ||
    !job.enrollmentId ||
    !idParam.safeParse(job.enrollmentId).success
  ) {
    throw new ExportBuildError("unsupported");
  }
  if (!(MEMBER_ROLES as readonly string[]).includes(job.requesterRole)) {
    throw new ExportBuildError("permission_lost");
  }
  const role = job.requesterRole as MemberRole;
  const staff = job.scope === "organization";
  // The scope's role (as app.report_export_requester_allowed): staff - owner/admin/coordinator
  // (reports:view); own - the learner (records:view-own).
  if (
    staff
      ? !STAFF_ROLES.includes(role) || !hasPermission(role, "reports:view")
      : role !== "learner" || !hasPermission(role, "records:view-own")
  ) {
    throw new ExportBuildError("permission_lost");
  }
  const actor = loaderActor(job, role);
  try {
    // ONE read-only REPEATABLE READ transaction as the requester: every loader below sees the
    // same snapshot (summary, hours, attempts, completions and certificate agree).
    const enrollmentId = job.enrollmentId;
    const data = await withDbSnapshot(dbContext(actor), () =>
      staff ? loadForStaff(actor, enrollmentId, signal) : loadForLearner(actor, enrollmentId),
    );
    return { data, actor };
  } catch (error) {
    throw accessError(error);
  }
}

// ------------------------------------------------------------------------- the certificate

export type CertificateOutcome =
  | { included: true; bytes: Uint8Array }
  | {
      included: false;
      /** none | revoked | not_allowed | missing | mismatch (for counts and tests only). */
      reason: "none" | "revoked" | "not_allowed" | "missing" | "mismatch";
    };

/**
 * The certificate PDF for the pack - through the EXISTING first-download path
 * (ensureCertificateDocument: generate + record + store when never downloaded, with
 * certificate.document_created), then the stored bytes are read back and accepted ONLY when their
 * size and SHA-256 equal the recorded ones (app.certificate_document_file, drizzle/0038). A
 * missing or different file is left out (never an unverified PDF); storage failures are
 * temporary (retried).
 */
export async function loadCertificatePdf(
  actor: OrgAccess,
  certificate: CertificateView | null,
  storage: FileStorage,
): Promise<CertificateOutcome> {
  if (!certificate) return { included: false, reason: "none" };
  if (certificate.state === "revoked") return { included: false, reason: "revoked" };

  // Loaded here, not at the top: the certificate module validates the web app's environment
  // (NEXT_PUBLIC_APP_URL - printed in a first-download certificate as its verification link), so
  // a worker process only needs it when it actually builds an evidence pack with a certificate.
  // A missing variable fails the pack as "internal" (never retried as a storage problem).
  const { ensureCertificateDocument } = await import("@/server/training/certificate-documents");
  let file: { key: string; sha256: string; size: number } | null;
  try {
    file = await withDbContext(dbContext(actor), async (tx) => {
      const ensured = await ensureCertificateDocument(tx, actor, certificate.id, storage);
      if (!ensured) return null;
      const { rows } = await tx.execute<{
        storage_key: string;
        sha256: string;
        size_bytes: number;
      }>(
        sql`SELECT storage_key, sha256, size_bytes
              FROM app.certificate_document_file(${actor.org.id}::uuid, ${certificate.id}::uuid)`,
      );
      const r = rows[0];
      if (!r || r.storage_key !== ensured.key) return null;
      return { key: r.storage_key, sha256: r.sha256, size: Number(r.size_bytes) };
    });
  } catch (error) {
    if (error instanceof AppError || isPgError(error)) throw error;
    // Storing a first-download document failed (nothing was recorded): retried later.
    throw new ExportStorageError({ cause: error });
  }
  if (!file) return { included: false, reason: "not_allowed" };
  if (!isStorageKey(file.key) || !Number.isSafeInteger(file.size) || file.size < 1) {
    return { included: false, reason: "mismatch" };
  }

  let bytes: Uint8Array;
  try {
    const head = await storage.head("files", file.key);
    if (!head) return { included: false, reason: "missing" };
    bytes = await storage.readRange("files", file.key, 0, file.size + 1);
  } catch (error) {
    if (isMissingFile(error)) return { included: false, reason: "missing" };
    throw new ExportStorageError({ cause: error });
  }
  if (bytes.length !== file.size || sha256Hex(bytes) !== file.sha256) {
    return { included: false, reason: "mismatch" };
  }
  return { included: true, bytes };
}

const isPgError = (e: unknown) =>
  !!e &&
  typeof e === "object" &&
  typeof (e as { code?: unknown }).code === "string" &&
  /^[0-9A-Z]{5}$/.test((e as { code: string }).code);

const isMissingFile = (e: unknown) =>
  !!e && typeof e === "object" && (e as { code?: unknown }).code === "ENOENT";

// -------------------------------------------------------------------------------- the files

const dateText = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "");
const label = (labels: Record<string, string>, v: string) => labels[v] ?? v;

export const HOURS_HEADINGS = [
  "Activity date",
  "Category",
  "Minutes",
  "Hours",
  "Description",
  "Approved on",
];
export const ATTEMPT_HEADINGS = [
  "Assessment",
  "Attempt number",
  "Date",
  "Score",
  "Maximum score",
  "Percentage",
  "Result",
  "Status",
];
export const COMPLETION_HEADINGS = ["Item", "Type", "Status", "Recorded on", "Revoked on"];

const csvLimits = {
  maxRows: 100_000,
  maxBytes: EVIDENCE_PACK_LIMITS.maxUncompressedBytes,
};

function csvFile(headings: readonly string[], rows: readonly (readonly CsvValue[])[]): Uint8Array {
  const csv = new CsvBuilder(headings, csvLimits);
  for (const r of rows) csv.addRow(r);
  return csv.toBytes();
}

export const hoursCsv = (hours: readonly EvidenceHour[]) =>
  csvFile(
    HOURS_HEADINGS,
    hours.map((h) => [
      h.activityDate,
      label(HOUR_CATEGORY_LABELS, h.category),
      h.minutes,
      Math.round((h.minutes / 60) * 100) / 100,
      h.description,
      dateText(h.approvedAt),
    ]),
  );

export const attemptsCsv = (attempts: readonly EvidenceAttempt[]) =>
  csvFile(
    ATTEMPT_HEADINGS,
    attempts.map((a) => [
      a.assessmentTitle,
      a.attemptNumber,
      dateText(a.recordedAt),
      a.totalPoints,
      a.possiblePoints,
      a.scorePercent,
      a.passed ? "pass" : "fail",
      a.status,
    ]),
  );

export const completionsCsv = (completions: readonly EvidenceCompletion[]) =>
  csvFile(
    COMPLETION_HEADINGS,
    completions.map((c) => [
      c.item,
      c.kind,
      c.status,
      dateText(c.recordedAt),
      dateText(c.revokedAt),
    ]),
  );

const KEY_VALUE: readonly PdfColumn[] = [
  { heading: "Detail", weight: 1 },
  { heading: "Value", weight: 3 },
];

/** The learner summary PDF (the 12.7 writer; the dashboard's wording; no new calculation). */
export async function summaryPdf(
  data: EvidenceData,
  certificate: { included: boolean },
  generatedAt: Date,
): Promise<Uint8Array> {
  const s = data.summary;
  const w = await ReportPdfWriter.create(
    A4_LANDSCAPE,
    {
      title: "Learner evidence summary",
      organizationName: data.organizationName,
      generatedAt,
      subtitle: `${data.learnerName} - ${data.programName} - ${data.cohortName}`,
    },
    PDF_LIMITS,
  );
  const table = (rows: readonly (readonly [string, string])[]) => {
    w.startTable(KEY_VALUE);
    for (const [k, v] of rows) w.addRow([k, v]);
    w.endTable();
  };

  w.section("Learner and enrollment");
  table([
    ["Learner", data.learnerName],
    ["Organization", data.organizationName],
    ["Program", data.programName],
    ["Cohort", data.cohortName],
    ["Enrollment status", label(ENROLLMENT_STATUS_LABELS, s.enrollmentStatus)],
    ["Enrolled", s.enrolledOn ?? "—"],
    ["Completed", s.completedOn ?? "—"],
    ["Withdrawn", s.withdrawnOn ?? "—"],
  ]);

  w.section("Progress and eligibility");
  table([
    ["Requirements met", `${s.requirementsMet} of ${s.requirementsTotal}`],
    ["Required hours", formatMinutes(s.requiredMinutes)],
    ["Approved hours", formatMinutes(s.approvedMinutes)],
    ["Pending review (not counted)", formatMinutes(s.pendingMinutes)],
    ["Assessments passed", `${s.assessmentsPassed} of ${s.assessmentsRequired}`],
    ["Assessment status", label(ASSESSMENT_STATUS_LABELS, s.assessmentStatus)],
    ["Eligibility", label(ELIGIBILITY_LABELS, s.eligibilityStatus)],
  ]);

  w.section("Approved training hours by category");
  w.startTable([
    { heading: "Category", weight: 2 },
    { heading: "Approved hours", weight: 1, align: "right" },
  ]);
  for (const c of data.hourTotals.byCategory) {
    w.addRow([label(HOUR_CATEGORY_LABELS, c.category), formatMinutes(c.approvedMinutes)]);
  }
  w.addRow(["Total", formatMinutes(data.hourTotals.approvedMinutes)]);
  w.endTable();
  w.note(
    `${data.hours.length} approved ${data.hours.length === 1 ? "entry" : "entries"} - listed in approved-training-hours.csv. Only approved hours count toward requirements.`,
  );

  w.section("Course completions");
  if (data.completions.length === 0) w.note("No completions recorded.");
  else {
    w.startTable([
      { heading: "Item", weight: 3 },
      { heading: "Status", weight: 1 },
      { heading: "Recorded", weight: 1, sample: "2026-12-31" },
      { heading: "Revoked", weight: 1, sample: "2026-12-31" },
    ]);
    for (const c of data.completions) {
      w.addRow([
        c.item,
        c.status === "revoked" ? "Revoked" : "Completed",
        dateText(c.recordedAt),
        dateText(c.revokedAt),
      ]);
    }
    w.endTable();
  }

  w.section("Assessment results");
  if (data.attempts.length === 0) w.note("No assessment attempts recorded.");
  else {
    w.startTable([
      { heading: "Assessment", weight: 3 },
      { heading: "Attempt", weight: 0.8, align: "right" },
      { heading: "Date", weight: 1, sample: "2026-12-31" },
      { heading: "Score", weight: 1, align: "right" },
      { heading: "Percentage", weight: 1, align: "right" },
      { heading: "Result", weight: 0.8 },
      { heading: "Status", weight: 0.9 },
    ]);
    for (const a of data.attempts) {
      w.addRow([
        a.assessmentTitle,
        String(a.attemptNumber),
        dateText(a.recordedAt),
        `${a.totalPoints} / ${a.possiblePoints}`,
        `${a.scorePercent}%`,
        a.passed ? "Pass" : "Fail",
        a.status === "voided" ? "Voided" : "Recorded",
      ]);
    }
    w.endTable();
  }

  w.section("Certificate");
  const cert = data.certificate;
  table([
    ["Certificate number", cert?.number ?? "—"],
    [
      "Status",
      cert ? label(LEARNER_CERTIFICATE_LABELS, cert.state) : LEARNER_CERTIFICATE_LABELS.none,
    ],
    ["Expires", cert ? (cert.expiresAt ? dateText(cert.expiresAt) : "Does not expire") : "—"],
    ["Included in this pack", certificate.included ? "Yes (certificate.pdf)" : "No"],
  ]);
  return w.finish();
}

// ------------------------------------------------------------------------------ manifest

export interface EvidenceManifest {
  format: typeof MANIFEST_FORMAT;
  version: typeof MANIFEST_VERSION;
  generatedAt: string;
  hash: { algorithm: "sha256"; covers: string };
  organization: { name: string };
  learner: { name: string };
  program: { name: string };
  cohort: { name: string };
  enrollment: { status: string };
  certificate: { included: boolean; number: string | null; state: string };
  files: ManifestFile[];
}

/** manifest.json: names, sizes and SHA-256 of every OTHER entry (never of itself). */
export function buildManifest(
  data: EvidenceData,
  files: readonly PackFile[],
  certificateIncluded: boolean,
  generatedAt: Date,
): EvidenceManifest {
  return {
    format: MANIFEST_FORMAT,
    version: MANIFEST_VERSION,
    generatedAt: generatedAt.toISOString(),
    hash: {
      algorithm: "sha256",
      covers:
        "the exact bytes of each listed ZIP entry as extracted (uncompressed); manifest.json is not listed",
    },
    organization: { name: data.organizationName },
    learner: { name: data.learnerName },
    program: { name: data.programName },
    cohort: { name: data.cohortName },
    enrollment: { status: data.summary.enrollmentStatus },
    certificate: {
      included: certificateIncluded,
      number: data.certificate?.number ?? null,
      state: data.certificate?.state ?? "none",
    },
    files: describeFiles(files),
  };
}

// ------------------------------------------------------------------------------- builder

/** What the worker's evidence-pack audit hook may record (counts only). */
export type EvidencePackStats = {
  files: number;
  hours: number;
  attempts: number;
  completions: number;
  certificateIncluded: boolean;
  learnerSelf: boolean;
};

export interface EvidenceBuiltFile extends BuiltFile {
  stats: EvidencePackStats;
}

export interface EvidenceBuildOptions {
  signal: AbortSignal;
  storage: FileStorage;
  now?: () => Date;
  limits?: EvidencePackLimits;
}

/** Builds the whole pack for a claimed job, as the requester. */
export async function buildEvidencePack(
  job: ClaimedExport,
  options: EvidenceBuildOptions,
): Promise<EvidenceBuiltFile> {
  const { signal } = options;
  const generatedAt = (options.now ?? (() => new Date()))();
  const { data, actor } = await loadEvidenceData(job, signal);
  if (signal.aborted) throw new ExportBuildError("timeout");

  const certificate = await loadCertificatePdf(actor, data.certificate, options.storage);
  if (signal.aborted) throw new ExportBuildError("timeout");

  const files: PackFile[] = [
    {
      name: EVIDENCE_FILES.summary,
      format: "pdf",
      bytes: await summaryPdf(data, certificate, generatedAt),
    },
    { name: EVIDENCE_FILES.hours, format: "csv", bytes: hoursCsv(data.hours) },
    { name: EVIDENCE_FILES.attempts, format: "csv", bytes: attemptsCsv(data.attempts) },
    { name: EVIDENCE_FILES.completions, format: "csv", bytes: completionsCsv(data.completions) },
  ];
  if (certificate.included) {
    files.push({ name: EVIDENCE_FILES.certificate, format: "pdf", bytes: certificate.bytes });
  }
  const manifest = buildManifest(data, files, certificate.included, generatedAt);
  files.push({
    name: EVIDENCE_FILES.manifest,
    format: "json",
    bytes: new TextEncoder().encode(JSON.stringify(manifest, null, 2) + "\n"),
  });

  const bytes = zipPackFiles(files, { mtime: generatedAt, limits: options.limits, signal });
  return {
    bytes,
    rowCount: data.hours.length + data.attempts.length + data.completions.length,
    contentType: ZIP_CONTENT_TYPE,
    stats: {
      files: files.length,
      hours: data.hours.length,
      attempts: data.attempts.length,
      completions: data.completions.length,
      certificateIncluded: certificate.included,
      learnerSelf: job.scope === "own",
    },
  };
}

// --------------------------------------------------------------------------------- audit

const STAT_KEYS = [
  "files",
  "hours",
  "attempts",
  "completions",
  "certificateIncluded",
  "learnerSelf",
] as const;

/**
 * `report.evidence_pack_generated` (design §14), the worker's onReady hook: written AFTER the
 * pack was recorded as ready (report.export_completed is written by the database in the same
 * transaction as the file). As the requester, in the export's organization (the existing
 * audit_events policy). Details: report, format, scope, exportId, enrollmentId, bytes and counts
 * - never names, emails, file contents, hashes, storage keys or verification codes. Other export
 * types: nothing.
 */
export async function auditEvidencePackReady(job: ClaimedExport, file: BuiltFile): Promise<void> {
  if (job.reportType !== "evidence_pack" || !job.enrollmentId) return;
  const counts: Record<string, number | boolean> = {};
  for (const k of STAT_KEYS) {
    const v = file.stats?.[k];
    if (typeof v === "number" || typeof v === "boolean") counts[k] = v;
  }
  await withDbContext(
    dbContext({ user: { id: job.requestedByUserId }, org: { id: job.organizationId } }),
    (tx) =>
      tx.insert(auditEvents).values({
        organizationId: job.organizationId,
        actorUserId: job.requestedByUserId,
        action: "report.evidence_pack_generated",
        targetType: "report_export",
        targetId: job.exportId,
        details: {
          report: "evidence_pack",
          format: "zip",
          scope: job.scope,
          exportId: job.exportId,
          enrollmentId: job.enrollmentId,
          bytes: file.bytes.length,
          ...counts,
        },
      }),
  );
}
