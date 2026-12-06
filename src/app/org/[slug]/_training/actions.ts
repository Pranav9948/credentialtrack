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
import { HOUR_CATEGORY_LABELS } from "./hours-format";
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
  addAssessmentRequirement,
  addCourseRequirement,
  addModuleRequirement,
  assessmentRequirementSchema,
  categoryHoursSchema,
  courseRequirementSchema,
  minDurationSchema,
  setMinimumDuration,
  minHoursSchema,
  moduleRequirementSchema,
  removeRequirement,
  setCategoryHours,
  setMinimumHours,
} from "@/server/training/requirements";
import {
  completeEnrollment,
  enrollLearner,
  enrollSchema,
  withdrawEnrollment,
  withdrawSchema,
} from "@/server/training/enrollments";
import {
  approveSchema,
  assignReviewer,
  assignReviewerSchema,
  revokeApproval,
  revokeApprovalSchema,
  editHoursSchema,
  editMyHours,
  logHours,
  logHoursSchema,
  rejectSchema,
  reviewHours,
  withdrawMyHours,
} from "@/server/training/hours";
import {
  assessmentCreateSchema,
  assessmentCriteriaSchema,
  assessmentStatusSchema,
  assessmentUpdateSchema,
  createAssessment,
  replaceAssessmentCriteria,
  setAssessmentStatus,
  updateAssessment,
} from "@/server/training/assessments";
import {
  recordAttempt,
  recordAttemptSchema,
  voidAttempt,
  voidAttemptSchema,
} from "@/server/training/assessment-attempts";
import {
  issueCertificate,
  revocationReasonSchema,
  revokeCertificate,
} from "@/server/training/certificates";
import {
  createProgram,
  programCreateSchema,
  programUpdateSchema,
  updateProgram,
} from "@/server/training/programs";
import { TRAINING_ACTION_PERMISSIONS, type TrainingAction } from "@/server/training/ui-permissions";
import { requestProgressRefresh } from "@/server/realtime/publisher";
import { formatMinutes } from "./format";

/** Stage 10.8: who an hours message is about (never more than the reviewer already sees). */
const learnerName = (e: { learner: { name: string } | null }) => e.learner?.name || "the learner";

/**
 * Actions that change cohort progress (Stage 8.7): after they succeed, a live-progress refresh
 * is requested. (PostgreSQL raises the revisions itself, so a missed request is caught up by the
 * next one or by a staff progress page opening.)
 */
const PROGRESS_ACTIONS: ReadonlySet<TrainingAction> = new Set<TrainingAction>([
  "setMinimumHours",
  "addCourseRequirement",
  "addModuleRequirement",
  "removeRequirement",
  "setMinimumDuration",
  "addAssessmentRequirement",
  "setCategoryHours",
  "recordCompletion",
  "revokeCompletion",
  "createCohort",
  "updateCohort",
  "setCohortStatus",
  "enrollLearner",
  "withdrawEnrollment",
  "completeEnrollment",
  "approveHours",
  "rejectHours",
  "logHours",
  "editHours",
  "withdrawHours",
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
  setProgramStatus: "You do not have permission to manage programs.",
  createCourse: "You do not have permission to manage courses.",
  updateCourse: "You do not have permission to manage courses.",
  setCourseStatus: "You do not have permission to manage courses.",
  moveCourse: "You do not have permission to manage courses.",
  createModule: "You do not have permission to manage modules.",
  updateModule: "You do not have permission to manage modules.",
  setModuleStatus: "You do not have permission to manage modules.",
  moveModule: "You do not have permission to manage modules.",
  setMinimumHours: "You do not have permission to manage credential requirements.",
  addCourseRequirement: "You do not have permission to manage credential requirements.",
  addModuleRequirement: "You do not have permission to manage credential requirements.",
  removeRequirement: "You do not have permission to manage credential requirements.",
  setMinimumDuration: "You do not have permission to manage credential requirements.",
  setCategoryHours: "You do not have permission to manage credential requirements.",
  addAssessmentRequirement: "You do not have permission to manage credential requirements.",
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
  approveHours: "You do not have permission to review hours.",
  rejectHours: "You do not have permission to review hours.",
  logHours: "Only learners can log their own hours.",
  editHours: "Only learners can change their own hours.",
  withdrawHours: "Only learners can withdraw their own hours.",
  assignReviewer: "Only coordinators, admins and owners can assign reviewers.",
  revokeApproval: "Only coordinators, admins and owners can revoke approvals.",
  createAssessment: "Only coordinators, admins and owners can manage assessments.",
  updateAssessment: "Only coordinators, admins and owners can manage assessments.",
  replaceAssessmentCriteria: "Only coordinators, admins and owners can manage assessments.",
  setAssessmentStatus: "Only coordinators, admins and owners can manage assessments.",
  recordAssessmentAttempt: "You do not have permission to record assessment attempts.",
  voidAssessmentAttempt: "Only coordinators, admins and owners can void attempts.",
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

export async function setMinimumHoursAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setMinimumHours",
    [programId],
    () => minHoursSchema.safeParse({ hours: num(fd, "hours") }),
    async (actor, input) => {
      await setMinimumHours(actor, programId, input.hours);
      return `Minimum set to ${input.hours} approved hours.`;
    },
  );
}

/** Stage 11.4: approved hours required in one hour category (set or change). */
export async function setCategoryHoursAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setCategoryHours",
    [programId],
    () =>
      categoryHoursSchema.safeParse({ category: text(fd, "category"), hours: num(fd, "hours") }),
    async (actor, input) => {
      await setCategoryHours(actor, programId, input.category, input.hours);
      return `Minimum set to ${input.hours} approved ${HOUR_CATEGORY_LABELS[input.category]} hours.`;
    },
  );
}

/** Stage 11.4: minimum programme duration in whole days (from each enrollment date). */
export async function setMinimumDurationAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setMinimumDuration",
    [programId],
    () => minDurationSchema.safeParse({ days: num(fd, "days") }),
    async (actor, input) => {
      await setMinimumDuration(actor, programId, input.days);
      return `Minimum duration set to ${input.days} day${input.days === 1 ? "" : "s"}.`;
    },
  );
}

/** Stage 11.4: require passing an assessment of this program. */
export async function addAssessmentRequirementAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "addAssessmentRequirement",
    [programId],
    () => assessmentRequirementSchema.safeParse({ assessmentId: text(fd, "assessmentId") }),
    async (actor, input) => {
      await addAssessmentRequirement(actor, programId, input.assessmentId);
      return "Assessment requirement added.";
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

// ---------------------------------------------------------------------------- hours: staff

export async function approveHoursAction(
  slug: string,
  entryId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "approveHours",
    [entryId],
    () => approveSchema.safeParse({ note: text(fd, "note") }),
    async (actor, input) => {
      const e = await reviewHours(actor, entryId, "approved", input.note ?? null);
      return `Approved ${formatMinutes(e.minutes)} for ${learnerName(e)}. These hours now count toward progress.`;
    },
  );
}

export async function rejectHoursAction(
  slug: string,
  entryId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "rejectHours",
    [entryId],
    () => rejectSchema.safeParse({ note: text(fd, "note") ?? "" }),
    async (actor, input) => {
      const e = await reviewHours(actor, entryId, "rejected", input.note);
      return `Rejected ${formatMinutes(e.minutes)} for ${learnerName(e)}. The learner can see your reason.`;
    },
  );
}

// -------------------------------------------------------------------------- hours: learner

export async function logHoursAction(
  slug: string,
  enrollmentId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "logHours",
    [enrollmentId],
    () =>
      logHoursSchema.safeParse({
        activityDate: text(fd, "activityDate"),
        minutes: num(fd, "minutes"),
        description: text(fd, "description"),
        category: text(fd, "category") || undefined,
        reviewerUserId: text(fd, "reviewerUserId") || undefined,
      }),
    async (actor, input) => {
      const e = await logHours(actor, enrollmentId, input);
      return `Submitted ${formatMinutes(e.minutes)} for review. You can edit or withdraw it until it is reviewed.`;
    },
  );
}

export async function editHoursAction(
  slug: string,
  entryId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "editHours",
    [entryId],
    () =>
      editHoursSchema.safeParse({
        activityDate: text(fd, "activityDate") || undefined,
        minutes: num(fd, "minutes"),
        description: text(fd, "description"),
        category: text(fd, "category") || undefined,
      }),
    async (actor, input) => {
      await editMyHours(actor, entryId, input);
      return "Changes saved. The entry is still waiting for review.";
    },
  );
}

export async function withdrawHoursAction(
  slug: string,
  entryId: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "withdrawHours",
    [entryId],
    () => z.object({}).safeParse({}),
    async (actor) => {
      await withdrawMyHours(actor, entryId);
      return "Entry withdrawn. It will not be reviewed and does not count.";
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

// ------------------------------------------------------------- hours: reviewers (Stage 10.4)

/** Coordinators and above (re)assign the reviewer of a submitted entry ("" = unassigned). */
export async function assignReviewerAction(
  slug: string,
  entryId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "assignReviewer",
    [entryId],
    () => assignReviewerSchema.safeParse({ reviewerUserId: text(fd, "reviewerUserId") || null }),
    async (actor, input) => {
      const entry = await assignReviewer(actor, entryId, input.reviewerUserId);
      return entry.reviewer
        ? `Assigned to ${entry.reviewer.name || "the trainer"}.`
        : "Reviewer cleared.";
    },
  );
}

// ------------------------------------------------------- hours: revoking (Stage 10.5)

/** Owner/admin/coordinator take back an approval (a reason is required). */
export async function revokeApprovalAction(
  slug: string,
  entryId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "revokeApproval",
    [entryId],
    () => revokeApprovalSchema.safeParse({ reason: text(fd, "reason") ?? "" }),
    async (actor, input) => {
      const e = await revokeApproval(actor, entryId, input.reason);
      return `Approval revoked for ${learnerName(e)} (${formatMinutes(e.minutes)}). These hours no longer count; the entry stays in the history.`;
    },
  );
}

// ------------------------------------------------------------- assessments (Stage 11.2)
// The database decides (trusted functions, owner/admin/coordinator only); these only parse the
// form. Criteria come as repeated fields; completely blank rows are ignored.

const criteriaFrom = (fd: FormData) => {
  const names = fd.getAll("criterionName").map((v) => (typeof v === "string" ? v : ""));
  const points = fd.getAll("criterionPoints").map((v) => (typeof v === "string" ? v.trim() : ""));
  return names
    .map((name, i) => ({ name, points: points[i] ?? "" }))
    .filter((c) => c.name.trim() !== "" || c.points !== "")
    .map((c) => ({ name: c.name, maxPoints: c.points === "" ? Number.NaN : Number(c.points) }));
};

export async function createAssessmentAction(
  slug: string,
  programId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "createAssessment",
    [programId],
    () =>
      assessmentCreateSchema.safeParse({
        title: text(fd, "title"),
        description: text(fd, "description"),
        courseId: text(fd, "courseId") || null,
        passMark: num(fd, "passMark"),
        maxAttempts: num(fd, "maxAttempts"),
        criteria: criteriaFrom(fd),
      }),
    async (actor, input) => {
      const a = await createAssessment(actor, programId, input);
      return `Assessment "${a.title}" created: ${a.criteriaCount} criteria, ${a.possiblePoints} points in total.`;
    },
  );
}

export async function updateAssessmentAction(
  slug: string,
  assessmentId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "updateAssessment",
    [assessmentId],
    () =>
      assessmentUpdateSchema.safeParse({
        title: text(fd, "title"),
        description: text(fd, "description") ?? "",
        courseId: text(fd, "courseId") || null,
        passMark: num(fd, "passMark"),
        maxAttempts: num(fd, "maxAttempts"),
      }),
    async (actor, input) => {
      await updateAssessment(actor, assessmentId, input);
      return "Assessment saved.";
    },
  );
}

export async function replaceAssessmentCriteriaAction(
  slug: string,
  assessmentId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "replaceAssessmentCriteria",
    [assessmentId],
    () => assessmentCriteriaSchema.safeParse({ criteria: criteriaFrom(fd) }),
    async (actor, input) => {
      const a = await replaceAssessmentCriteria(actor, assessmentId, input.criteria);
      return `Criteria saved: ${a.criteriaCount} criteria, ${a.possiblePoints} points in total.`;
    },
  );
}

export async function setAssessmentStatusAction(
  slug: string,
  assessmentId: string,
  status: string,
): Promise<TrainingFormState> {
  return run(
    slug,
    "setAssessmentStatus",
    [assessmentId],
    () => assessmentStatusSchema.safeParse({ status }),
    async (actor, input) => {
      await setAssessmentStatus(actor, assessmentId, input.status);
      return input.status === "archived"
        ? "Assessment archived. It keeps its history and accepts no new attempts."
        : "Assessment reactivated.";
    },
  );
}

// ------------------------------------------------------ assessment attempts (Stage 11.3)
// Points arrive as `points:<criterionId>` fields; the server sends exactly those to the
// database, which calculates totals, score and pass/fail itself.

export async function recordAttemptAction(
  slug: string,
  enrollmentId: string,
  assessmentId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  const scores = [...fd.keys()]
    .filter((k) => k.startsWith("points:"))
    .map((k) => {
      const raw = text(fd, k)?.trim() ?? "";
      return {
        criterionId: k.slice("points:".length),
        points: raw === "" ? Number.NaN : Number(raw),
      };
    });
  return run(
    slug,
    "recordAssessmentAttempt",
    [enrollmentId, assessmentId],
    () => recordAttemptSchema.safeParse({ scores, note: text(fd, "note") ?? "" }),
    async (actor, input) => {
      const a = await recordAttempt(actor, enrollmentId, assessmentId, input);
      return `Attempt ${a.attemptNumber} recorded: ${a.totalPoints}/${a.possiblePoints} (${a.scorePercent}%) - ${a.passed ? "passed" : "not passed"}.`;
    },
  );
}

export async function voidAttemptAction(
  slug: string,
  attemptId: string,
  _prev: TrainingFormState,
  fd: FormData,
): Promise<TrainingFormState> {
  return run(
    slug,
    "voidAssessmentAttempt",
    [attemptId],
    () => voidAttemptSchema.safeParse({ reason: text(fd, "reason") ?? "" }),
    async (actor, input) => {
      const a = await voidAttempt(actor, attemptId, input.reason);
      return `Attempt ${a.attemptNumber} voided. It stays in the history and no longer counts.`;
    },
  );
}
