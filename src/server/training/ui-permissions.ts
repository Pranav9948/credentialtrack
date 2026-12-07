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
  // Stage 11.2: an assessment and its criteria (staff; learners see theirs on My progress).
  assessment: "programs:view",
  // Stage 11.8: certificate expiry lists (managers; the database checks the role again).
  certificateExpiry: "certificates:issue",
  // Stage 11.10: the certificate register (the same page, extended) and one certificate's
  // staff detail/history (managers; the database checks again); a learner's own certificates.
  certificateRegister: "certificates:issue",
  certificateDetail: "certificates:issue",
  myCertificates: "records:view-own",
  // Stage 12.3: the reporting dashboard (owner/admin/coordinator) and a learner's own report
  // (the loaders and the database functions check again).
  reports: "reports:view",
  myReport: "records:view-own",
  // Stage 12.6: "My exports" (the database lists only the caller's own exports; owners and
  // admins also see the organization's export metadata).
  reportExports: "reports:view",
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
  // Stage 11.2: assessments (owner/admin/coordinator; the database checks again).
  createAssessment: "programs:manage",
  updateAssessment: "programs:manage",
  replaceAssessmentCriteria: "programs:manage",
  setAssessmentStatus: "programs:manage",
  // Stage 11.3: assessors only as active cohort trainers (checked by the database).
  recordAssessmentAttempt: "assessments:conduct",
  voidAssessmentAttempt: "cohorts:manage",
  // Stage 11.4: new requirement kinds and certificate settings (owner/admin/coordinator).
  setMinimumDuration: "programs:manage",
  setCategoryHours: "programs:manage",
  addAssessmentRequirement: "programs:manage",
  updateCertificateSettings: "programs:manage",
  // Stage 11.6: issue a certificate (owner/admin/coordinator; app.issue_certificate checks again
  // and re-evaluates eligibility in the same transaction).
  issueCertificate: "certificates:issue",
  // Stage 11.9: revoke a certificate permanently, with a reason (owner/admin/coordinator;
  // app.revoke_certificate checks again).
  revokeCertificate: "certificates:issue",
  // Stage 9.6: learning materials (uploads and replacements go through the 9.4 API routes).
  updateMaterial: "programs:manage",
  archiveMaterial: "programs:manage",
} as const satisfies Record<string, Permission>;

export type TrainingAction = keyof typeof TRAINING_ACTION_PERMISSIONS;
