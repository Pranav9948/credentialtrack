"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { checkOrgPermission, type OrgAccess } from "@/server/authz/org-access";
import { AppError, fromDatabaseError } from "@/server/errors";
import { requestLogger } from "@/server/log/request";
import {
  cohortCreateSchema,
  cohortUpdateSchema,
  createCohort,
  updateCohort,
} from "@/server/training/cohorts";
import { idParam } from "@/server/training/common";
import {
  courseCreateSchema,
  courseUpdateSchema,
  createCourse,
  moveCourse,
  updateCourse,
} from "@/server/training/courses";
import {
  createModule,
  moduleCreateSchema,
  moduleUpdateSchema,
  moveModule,
  updateModule,
} from "@/server/training/modules";
import {
  recordCompletion,
  recordCompletionSchema,
  revokeCompletion,
} from "@/server/training/completions";
import { archiveMaterial, updateMaterial, updateMaterialSchema } from "@/server/training/materials";
import { directionSchema } from "@/server/training/ordering";
import { assignTrainer, assignTrainerSchema, removeTrainer } from "@/server/training/trainers";
import {
  addCourseRequirement,
  addModuleRequirement,
  addTrainerAssessmentRequirement,
  courseRequirementSchema,
  moduleRequirementSchema,
  removeRequirement,
} from "@/server/training/requirements";
import {
  completeEnrollment,
  enrollLearner,
  enrollSchema,
  withdrawEnrollment,
  withdrawSchema,
} from "@/server/training/enrollments";
import {
  answersSchema,
  markAnswers,
  marksSchema,
  questionsSchema,
  requestAssessment,
  sendQuestions,
  submitAnswers,
} from "@/server/training/assessment-requests";
import { markNotificationsRead } from "@/server/training/notifications";
import {
  issueCertificate,
  revocationReasonSchema,
  revokeCertificate,
} from "@/server/training/certificates";
import {
  createProgram,
  getProgram,
  programCreateSchema,
  programUpdateSchema,
  updateProgram,
} from "@/server/training/programs";
import { TRAINING_ACTION_PERMISSIONS, type TrainingAction } from "@/server/training/ui-permissions";
import { requestProgressRefresh } from "@/server/realtime/publisher";

/**
 * Actions that change cohort progress (Stage 8.7): after they succeed, a live-progress refresh
 * is requested. (PostgreSQL raises the revisions itself, so a missed request is caught up by the
 * next one or by a staff progress page opening.)
 */
const PROGRESS_ACTIONS: ReadonlySet<TrainingAction> = new Set<TrainingAction>([
  "addCourseRequirement",
  "addModuleRequirement",
  "removeRequirement",
  "addTrainerAssessmentRequirement",
  "markAssessmentAnswers",
  "requestAssessment",
  "recordCompletion",
  "revokeCompletion",
  "createCohort",
  "updateCohort",
  "setCohortStatus",
  "enrollLearner",
  "withdrawEnrollment",
  "completeEnrollment",
]);

/**
 * Training Server Actions (Stage 7.3). Each one:
 * 1. re-checks its permission on the server (TRAINING_ACTION_PERMISSIONS - same as the API),
 * 2. validates input with the Stage 6 schemas,
 * 3. calls the Stage 6 service (which, with RLS and the database guards, holds every rule),
 * 4. turns refusals into friendly messages (field errors where the service gives them).
 */

export interface TrainingFormState {
  status: "idle" | "success" | "error";
  message?: string;
  fieldErrors?: Record<string, string>;
}

const FORBIDDEN: Record<TrainingAction, string> = {
  createProgram: "You do not have permission to manage programs.",
  updateProgram: "You do not have permission to manage programs.",
  setProgramAssessor: "You do not have permission to manage programs.",
  setProgramStatus: "You do not have permission to manage programs.",
  createCourse: "You do not have permission to manage courses.",
  updateCourse: "You do not have permission to manage courses.",
  setCourseStatus: "You do not have permission to manage courses.",
  moveCourse: "You do not have permission to manage courses.",
  createModule: "You do not have permission to manage modules.",
  updateModule: "You do not have permission to manage modules.",
  setModuleStatus: "You do not have permission to manage modules.",
  moveModule: "You do not have permission to manage modules.",
  addCourseRequirement: "You do not have permission to manage credential requirements.",
  addModuleRequirement: "You do not have permission to manage credential requirements.",
  removeRequirement: "You do not have permission to manage credential requirements.",
  addTrainerAssessmentRequirement: "You do not have permission to manage credential requirements.",
  updateCertificateSettings: "You do not have permission to change certificate settings.",
  issueCertificate: "Only coordinators, admins and owners can issue certificates.",
  revokeCertificate: "Only coordinators, admins and owners can revoke certificates.",
  assignTrainer: "You do not have permission to manage cohort trainers.",
  removeTrainer: "You do not have permission to manage cohort trainers.",
  recordCompletion: "You do not have permission to record completions.",
  revokeCompletion: "You do not have permission to revoke completions.",
  createCohort: "You do not have permission to manage cohorts.",
  updateCohort: "You do not have permission to manage cohorts.",
  setCohortStatus: "You do not have permission to manage cohorts.",
  enrollLearner: "You do not have permission to manage enrollments.",
  withdrawEnrollment: "You do not have permission to manage enrollments.",
  completeEnrollment: "You do not have permission to manage enrollments.",
  requestAssessment: "Only learners can ask for an assessment.",
  sendAssessmentQuestions: "You do not have permission to assess learners.",
  submitAssessmentAnswers: "Only learners can answer an assessment.",
  markAssessmentAnswers: "You do not have permission to assess learners.",
  markNotificationsRead: "You do not have access to this organization.",
  updateMaterial: "You do not have permission to manage materials.",
  archiveMaterial: "You do not have permission to manage materials.",
};

function fromZod(error: z.ZodError): TrainingFormState {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.length ? String(issue.path[0]) : "_";
    fieldErrors[key] ??= issue.message;
  }
  return {
    status: "error",
    message: error.issues[0]?.message ?? "Please check the form.",
    fieldErrors,
  };
}

async function run<T>(
  slug: string,
  action: TrainingAction,
  ids: readonly unknown[],
  parse: () => z.ZodSafeParseResult<T>,
  operation: (actor: OrgAccess, input: T) => Promise<string>,
): Promise<TrainingFormState> {
  const access = await checkOrgPermission(slug, TRAINING_ACTION_PERMISSIONS[action]);
  switch (access.status) {
    case "ok":
      break;
    case "unauthenticated":
    case "stale-session":
      redirect(`/auth/login?returnTo=${encodeURIComponent(`/org/${slug}`)}`);
    case "not-found":
      return { status: "error", message: "Organization not found." };
    case "suspended":
      return { status: "error", message: "This organization is suspended." };
    case "forbidden":
      return { status: "error", message: FORBIDDEN[action] };
  }
  // Bound ids come from the page, but a client can send anything: validate them too.
  if (!ids.every((id) => idParam.safeParse(id).success)) {
    return { status: "error", message: "Invalid request." };
  }
  const parsed = parse();
  if (!parsed.success) return fromZod(parsed.error);

  try {
    const message = await operation(
      { user: access.user, org: access.org, role: access.role },
      parsed.data,
    );
    refresh();
    // After the change committed: best-effort live-progress refresh (never throws/blocks).
    if (PROGRESS_ACTIONS.has(action)) {
      requestProgressRefresh({ user: access.user, org: access.org });
    }
    return { status: "success", message };
  } catch (error) {
    const known = error instanceof AppError ? error : fromDatabaseError(error);
    if (known && known.code !== "INTERNAL") {
      return { status: "error", message: known.message, fieldErrors: known.fieldErrors };
    }
    (await requestLogger({ action, slug })).error({ err: error }, "Training action failed");
    return { status: "error", message: "Something went wrong. Please try again." };
  }
}

/** A form value as a string, or undefined when the field is absent. */
const text = (fd: FormData, key: string): string | undefined => {
  const v = fd.get(key);
  return typeof v === "string" ? v : undefined;
};
/** A number field: blank -> undefined (the schema then says it is required/unchanged). */
const num = (fd: FormData, key: string): number | undefined => {
  const v = text(fd, key)?.trim();
  return v ? Number(v) : undefined;
};

// ------------------------------------------------------------------------------ programs

export async function createProgramAction(
  slug: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "createProgram",
    [],
    () =>
      programCreateSchema.safeParse({
        name: text(fd, "name"),
        code: text(fd, "code"),
        description: text(fd, "description"),
        // Stage 13.1: "" (or no field) = no assessor.
        assessorUserId: text(fd, "assessorUserId") || null,
      }),
    async (actor, input) => {
      const program = await createProgram(actor, input);
      return `Program "${program.name}" created.`;
    },
  );
}

export async function updateProgramAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "updateProgram",
    [programId],
    () =>
      programUpdateSchema.safeParse({
        name: text(fd, "name"),
        code: text(fd, "code"),
        description: text(fd, "description"),
      }),
    async (actor, input) => {
      await updateProgram(actor, programId, input);
      return "Program saved.";
    },
  );
}

/**
 * Stage 13.1: the program's assessor - receives the program's assessment requests. An empty
 * choice removes the assessor (requests then go to the cohort's trainers, else the managers).
 */
export async function setProgramAssessorAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setProgramAssessor",
    [programId],
    () => programUpdateSchema.safeParse({ assessorUserId: text(fd, "assessorUserId") || null }),
    async (actor, input) => {
      const before = await getProgram(actor, programId);
      const p = await updateProgram(actor, programId, input);
      if (p.assessorUserId === before.assessorUserId) return "No change.";
      return p.assessorUserId
        ? "Assessor saved. New assessment requests for this program go to them."
        : "Assessor removed. Requests go to the cohort's trainers, or else to the managers.";
    },
  );
}

/**
 * Stage 11.4: certificate title and validity. An empty validity box means "never expires".
 */
export async function updateCertificateSettingsAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "updateCertificateSettings",
    [programId],
    () =>
      programUpdateSchema.safeParse({
        certificateTitle: text(fd, "certificateTitle") ?? "",
        certificateValidityMonths: num(fd, "certificateValidityMonths") ?? null,
      }),
    async (actor, input) => {
      const p = await updateProgram(actor, programId, input);
      return `Certificate settings saved: "${p.certificateTitle}", ${
        p.certificateValidityMonths === null
          ? "never expires"
          : `valid for ${p.certificateValidityMonths} month${p.certificateValidityMonths === 1 ? "" : "s"}`
      }.`;
    },
  );
}

export async function setProgramStatusAction(
  slug: string,
  programId: string,
  status: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setProgramStatus",
    [programId],
    () => programUpdateSchema.safeParse({ status }),
    async (actor, input) => {
      const program = await updateProgram(actor, programId, input);
      return program.status === "archived" ? "Program archived." : "Program unarchived.";
    },
  );
}

// ------------------------------------------------------------------- courses and modules

export async function createCourseAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "createCourse",
    [programId],
    () =>
      courseCreateSchema.safeParse({
        name: text(fd, "name"),
        code: text(fd, "code"),
        description: text(fd, "description"),
        isPractical: fd.get("isPractical") === "on",
      }),
    async (actor, input) => {
      const course = await createCourse(actor, programId, input);
      return `Course "${course.name}" created.`;
    },
  );
}

export async function updateCourseAction(
  slug: string,
  courseId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "updateCourse",
    [courseId],
    () =>
      courseUpdateSchema.safeParse({
        name: text(fd, "name"),
        code: text(fd, "code"),
        description: text(fd, "description"),
        // The edit form always has the checkbox: unticked = a normal course.
        isPractical: fd.get("isPractical") === "on",
      }),
    async (actor, input) => {
      await updateCourse(actor, courseId, input);
      return "Course saved.";
    },
  );
}

export async function setCourseStatusAction(
  slug: string,
  courseId: string,
  status: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setCourseStatus",
    [courseId],
    () => courseUpdateSchema.safeParse({ status }),
    async (actor, input) => {
      const course = await updateCourse(actor, courseId, input);
      return course.status === "archived" ? "Course archived." : "Course unarchived.";
    },
  );
}

export async function moveCourseAction(
  slug: string,
  courseId: string,
  direction: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "moveCourse",
    [courseId],
    () => directionSchema.safeParse(direction),
    async (actor, dir) => {
      await moveCourse(actor, courseId, dir);
      return "Order saved.";
    },
  );
}

export async function createModuleAction(
  slug: string,
  courseId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "createModule",
    [courseId],
    () =>
      moduleCreateSchema.safeParse({
        name: text(fd, "name"),
        description: text(fd, "description"),
      }),
    async (actor, input) => {
      const mod = await createModule(actor, courseId, input);
      return `Module "${mod.name}" created.`;
    },
  );
}

export async function updateModuleAction(
  slug: string,
  moduleId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "updateModule",
    [moduleId],
    () =>
      moduleUpdateSchema.safeParse({
        name: text(fd, "name"),
        description: text(fd, "description"),
      }),
    async (actor, input) => {
      await updateModule(actor, moduleId, input);
      return "Module saved.";
    },
  );
}

export async function setModuleStatusAction(
  slug: string,
  moduleId: string,
  status: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setModuleStatus",
    [moduleId],
    () => moduleUpdateSchema.safeParse({ status }),
    async (actor, input) => {
      const mod = await updateModule(actor, moduleId, input);
      return mod.status === "archived" ? "Module archived." : "Module unarchived.";
    },
  );
}

export async function moveModuleAction(
  slug: string,
  moduleId: string,
  direction: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "moveModule",
    [moduleId],
    () => directionSchema.safeParse(direction),
    async (actor, dir) => {
      await moveModule(actor, moduleId, dir);
      return "Order saved.";
    },
  );
}

// ------------------------------------------------------------- credential requirements

/** Stage 13: require the trainer's assessment again (it is added automatically to new programs). */
export async function addTrainerAssessmentRequirementAction(
  slug: string,
  programId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "addTrainerAssessmentRequirement",
    [programId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await addTrainerAssessmentRequirement(actor, programId);
      return "The trainer's assessment is required again.";
    },
  );
}

export async function addCourseRequirementAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "addCourseRequirement",
    [programId],
    () => courseRequirementSchema.safeParse({ courseId: text(fd, "courseId") }),
    async (actor, input) => {
      await addCourseRequirement(actor, programId, input.courseId);
      return "Course requirement added.";
    },
  );
}

export async function addModuleRequirementAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "addModuleRequirement",
    [programId],
    () => moduleRequirementSchema.safeParse({ moduleId: text(fd, "moduleId") }),
    async (actor, input) => {
      await addModuleRequirement(actor, programId, input.moduleId);
      return "Module requirement added.";
    },
  );
}

export async function removeRequirementAction(
  slug: string,
  requirementId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "removeRequirement",
    [requirementId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await removeRequirement(actor, requirementId);
      return "Requirement removed.";
    },
  );
}

// ------------------------------------------------------------------------------ trainers

export async function assignTrainerAction(
  slug: string,
  cohortId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "assignTrainer",
    [cohortId],
    () => assignTrainerSchema.safeParse({ userId: text(fd, "userId") }),
    async (actor, input) => {
      await assignTrainer(actor, cohortId, input.userId);
      return "Trainer assigned.";
    },
  );
}

export async function removeTrainerAction(
  slug: string,
  assignmentId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "removeTrainer",
    [assignmentId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await removeTrainer(actor, assignmentId);
      return "Trainer removed.";
    },
  );
}

// --------------------------------------------------------------------------- completions

/** Form fields: kind ("course" | "module"), courseId or moduleId, note (optional). */
export async function recordCompletionAction(
  slug: string,
  enrollmentId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  const kind = text(fd, "kind");
  return run(
    slug,
    "recordCompletion",
    [enrollmentId],
    () =>
      recordCompletionSchema.safeParse(
        kind === "module"
          ? { kind, moduleId: text(fd, "moduleId"), note: text(fd, "note") }
          : { kind, courseId: text(fd, "courseId"), note: text(fd, "note") },
      ),
    async (actor, input) => {
      await recordCompletion(actor, enrollmentId, input);
      return input.kind === "module"
        ? "Module marked as completed."
        : "Course marked as completed.";
    },
  );
}

export async function revokeCompletionAction(
  slug: string,
  completionId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "revokeCompletion",
    [completionId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await revokeCompletion(actor, completionId);
      return "Completion revoked.";
    },
  );
}

// ------------------------------------------------------------------------------- cohorts

export async function createCohortAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "createCohort",
    [programId],
    () =>
      cohortCreateSchema.safeParse({
        name: text(fd, "name"),
        startDate: text(fd, "startDate"),
        endDate: text(fd, "endDate"),
        status: text(fd, "status") || undefined,
      }),
    async (actor, input) => {
      const cohort = await createCohort(actor, programId, input);
      return `Cohort "${cohort.name}" created.`;
    },
  );
}

export async function updateCohortAction(
  slug: string,
  cohortId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "updateCohort",
    [cohortId],
    () =>
      cohortUpdateSchema.safeParse({
        name: text(fd, "name"),
        startDate: text(fd, "startDate"),
        endDate: text(fd, "endDate"),
      }),
    async (actor, input) => {
      await updateCohort(actor, cohortId, input);
      return "Cohort saved.";
    },
  );
}

export async function setCohortStatusAction(
  slug: string,
  cohortId: string,
  status: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setCohortStatus",
    [cohortId],
    () => cohortUpdateSchema.safeParse({ status }),
    async (actor, input) => {
      const cohort = await updateCohort(actor, cohortId, input);
      return `Cohort is now ${cohort.status}.`;
    },
  );
}

// --------------------------------------------------------------------------- enrollments

export async function enrollLearnerAction(
  slug: string,
  cohortId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "enrollLearner",
    [cohortId],
    () => enrollSchema.safeParse({ userId: text(fd, "userId") }),
    async (actor, input) => {
      const enrollment = await enrollLearner(actor, cohortId, input);
      return `${enrollment.learner?.name || "Learner"} enrolled.`;
    },
  );
}

export async function withdrawEnrollmentAction(
  slug: string,
  enrollmentId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "withdrawEnrollment",
    [enrollmentId],
    () => withdrawSchema.safeParse({ note: text(fd, "note") }),
    async (actor, input) => {
      await withdrawEnrollment(actor, enrollmentId, input);
      return "Enrollment withdrawn.";
    },
  );
}

export async function completeEnrollmentAction(
  slug: string,
  enrollmentId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "completeEnrollment",
    [enrollmentId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await completeEnrollment(actor, enrollmentId);
      return "Enrollment completed.";
    },
  );
}

// -------------------------------------------------------------------------- certificates

/**
 * Stage 11.6: issue the certificate of one enrollment. Nothing is sent but the bound id: the
 * database re-checks the permission, re-evaluates eligibility and refuses duplicates.
 */
export async function issueCertificateAction(
  slug: string,
  enrollmentId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "issueCertificate",
    [enrollmentId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      const c = await issueCertificate(actor, enrollmentId);
      return `Certificate ${c.number} issued.`;
    },
  );
}

/**
 * Stage 11.9: revoke a certificate - permanently, with a reason. The database re-checks the
 * permission and the reason, refuses a second revocation and writes the audit event.
 */
export async function revokeCertificateAction(
  slug: string,
  certificateId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "revokeCertificate",
    [certificateId],
    () =>
      z.object({ reason: revocationReasonSchema }).safeParse({ reason: text(fd, "reason") ?? "" }),
    async (actor, input) => {
      const c = await revokeCertificate(actor, certificateId, input.reason);
      return `Certificate ${c.number} revoked. It now shows as revoked everywhere, including public verification.`;
    },
  );
}

// ------------------------------------------------------------------- materials (Stage 9.6)
// Title/description and archiving. Uploads and replacements need the browser to send the file
// straight to storage, so they use the API routes (src/app/api/v1/orgs/[slug]/materials).

export async function updateMaterialAction(
  slug: string,
  materialId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "updateMaterial",
    [materialId],
    () =>
      updateMaterialSchema.safeParse({
        title: text(fd, "title"),
        description: text(fd, "description"),
      }),
    async (actor, input) => {
      await updateMaterial(actor, materialId, input);
      return "Material saved.";
    },
  );
}

export async function archiveMaterialAction(
  slug: string,
  materialId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "archiveMaterial",
    [materialId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await archiveMaterial(actor, materialId);
      return "Material archived. Learners can no longer open it.";
    },
  );
}

// ------------------------------------------------ trainer-written assessments (Stage 13)
// The database decides who may act and records everything (drizzle/0046). Questions, answers
// and marks arrive as ONE JSON field ("payload") built by the form; the service validates it.

const payload = (fd: FormData): unknown => {
  const raw = text(fd, "payload");
  if (!raw || raw.length > 400_000) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

/** Learner: ask for the assessment once every course is complete. */
export async function requestAssessmentAction(
  slug: string,
  enrollmentId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "requestAssessment",
    [enrollmentId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await requestAssessment(actor, enrollmentId);
      return "Your request was sent. Your trainer will send you the questions.";
    },
  );
}

/** Trainer: send the questions and the passing marks. */
export async function sendQuestionsAction(
  slug: string,
  requestId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "sendAssessmentQuestions",
    [requestId],
    () => questionsSchema.safeParse(payload(fd) ?? {}),
    async (actor, input) => {
      await sendQuestions(actor, requestId, input);
      return "Questions sent. The learner has been notified.";
    },
  );
}

/** Learner: send the answers. */
export async function submitAnswersAction(
  slug: string,
  requestId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "submitAssessmentAnswers",
    [requestId],
    () => answersSchema.safeParse(payload(fd) ?? []),
    async (actor, input) => {
      await submitAnswers(actor, requestId, input);
      return "Your answers were sent to your trainer.";
    },
  );
}

/** Trainer: mark every answer; a pass issues the certificate automatically. */
export async function markAnswersAction(
  slug: string,
  requestId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "markAssessmentAnswers",
    [requestId],
    () => marksSchema.safeParse(payload(fd) ?? {}),
    async (actor, input) => {
      const r = await markAnswers(actor, requestId, input);
      if (!r.passed)
        return `Marked: ${r.awardedMarks} marks - not passed. The learner can ask again.`;
      return r.certificateId
        ? `Marked: ${r.awardedMarks} marks - passed. The certificate was issued automatically.`
        : `Marked: ${r.awardedMarks} marks - passed. The certificate will be available once every requirement is met.`;
    },
  );
}

/** Any member: mark their own notifications as read (one, or all when no id is given). */
export async function markNotificationsReadAction(
  slug: string,
  notificationId: string | null,
): Promise<TrainingFormState> {
  return run(
    slug,
    "markNotificationsRead",
    notificationId ? [notificationId] : [],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await markNotificationsRead(actor, notificationId ? [notificationId] : null);
      return "Marked as read.";
    },
  );
}
