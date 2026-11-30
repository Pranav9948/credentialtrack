import "server-only";
import type { Permission } from "@/server/authz/permissions";

/**
 * Training UI (Stage 7.3): the permission each page and Server Action requires. Pages pass these
 * to requireOrgPermission; actions to checkOrgPermission. They are exactly the permissions the
 * Stage 6 API routes use, so the UI and the API cannot allow different things. RLS and the
 * database guards enforce the same rules again.
 */
export const TRAINING_PAGE_PERMISSIONS = {
  programs: "programs:view",
  program: "programs:view",
  cohort: "cohorts:view",
  course: "programs:view",
  hoursReview: "hours:approve",
  myTraining: "records:view-own",
} as const satisfies Record<string, Permission>;

export const TRAINING_ACTION_PERMISSIONS = {
  createProgram: "programs:manage",
  updateProgram: "programs:manage",
  setProgramStatus: "programs:manage",
  createCourse: "programs:manage",
  updateCourse: "programs:manage",
  setCourseStatus: "programs:manage",
  moveCourse: "programs:manage",
  createModule: "programs:manage",
  updateModule: "programs:manage",
  setModuleStatus: "programs:manage",
  moveModule: "programs:manage",
  setMinimumHours: "programs:manage",
  addCourseRequirement: "programs:manage",
  addModuleRequirement: "programs:manage",
  removeRequirement: "programs:manage",
  assignTrainer: "cohorts:manage",
  removeTrainer: "cohorts:manage",
  createCohort: "cohorts:manage",
  updateCohort: "cohorts:manage",
  setCohortStatus: "cohorts:manage",
  enrollLearner: "learners:enroll",
  withdrawEnrollment: "learners:enroll",
  completeEnrollment: "learners:enroll",
  approveHours: "hours:approve",
  rejectHours: "hours:approve",
  logHours: "hours:submit-own",
  editHours: "hours:submit-own",
  withdrawHours: "hours:submit-own",
} as const satisfies Record<string, Permission>;

export type TrainingAction = keyof typeof TRAINING_ACTION_PERMISSIONS;
