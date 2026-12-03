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
  cohorts: "cohorts:view",
  // Stage 8.6 (the loaders check the same permissions again).
  cohortProgress: "enrollments:view",
  learnerProgress: "enrollments:view",
  myProgress: "records:view-own",
  course: "programs:view",
  hoursReview: "hours:approve",
  myTraining: "records:view-own",
  // Stage 10.6: approved-hours ledger (the loaders check the same permissions again).
  hoursLedger: "enrollments:view",
  myApprovedHours: "records:view-own",
  // Stage 10.7: hours audit history (the loaders and database functions check again).
  hoursHistory: "enrollments:view",
  myHoursHistory: "records:view-own",
  hoursAudit: "audit:view",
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
  // Stage 8.3. Assessors additionally need an active trainer assignment to the cohort
  // (checked by the service and the database, not by the role alone).
  recordCompletion: "assessments:conduct",
  revokeCompletion: "assessments:conduct",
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
  // Stage 10.4: coordinators and above (re)assign reviewers (enforced again by the database).
  assignReviewer: "cohorts:manage",
  // Stage 10.5: owner/admin/coordinator take back an approval (enforced again by the database).
  revokeApproval: "cohorts:manage",
  // Stage 9.6: learning materials (uploads and replacements go through the 9.4 API routes).
  updateMaterial: "programs:manage",
  archiveMaterial: "programs:manage",
} as const satisfies Record<string, Permission>;

export type TrainingAction = keyof typeof TRAINING_ACTION_PERMISSIONS;
