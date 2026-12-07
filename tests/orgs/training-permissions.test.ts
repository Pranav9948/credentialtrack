import { describe, expect, it } from "vitest";
import { navItemsFor } from "@/components/org-nav";
import { MEMBER_ROLES, hasPermission, type MemberRole } from "@/server/authz/permissions";
import {
  TRAINING_ACTION_PERMISSIONS,
  TRAINING_PAGE_PERMISSIONS,
} from "@/server/training/ui-permissions";

/**
 * Stage 7.3: who may open each training page and run each training action. Written out per role
 * on purpose, so a change to the permission matrix that widens access fails here.
 */
const PAGES: Record<keyof typeof TRAINING_PAGE_PERMISSIONS, MemberRole[]> = {
  programs: ["owner", "admin", "coordinator", "assessor"],
  program: ["owner", "admin", "coordinator", "assessor"],
  cohort: ["owner", "admin", "coordinator", "assessor"],
  cohorts: ["owner", "admin", "coordinator", "assessor"],
  cohortProgress: ["owner", "admin", "coordinator", "assessor"],
  learnerProgress: ["owner", "admin", "coordinator", "assessor"],
  myProgress: ["learner"],
  course: ["owner", "admin", "coordinator", "assessor"],
  hoursReview: ["owner", "admin", "coordinator", "assessor"],
  myTraining: ["learner"],
  hoursLedger: ["owner", "admin", "coordinator", "assessor"],
  myApprovedHours: ["learner"],
  hoursHistory: ["owner", "admin", "coordinator", "assessor"],
  myHoursHistory: ["learner"],
  hoursAudit: ["owner", "admin"],
  assessment: ["owner", "admin", "coordinator", "assessor"],
  // Stage 11.8: certificate expiry lists - managers only (NOT assessors).
  certificateExpiry: ["owner", "admin", "coordinator"],
  // Stage 11.10: the register and a certificate's detail - managers only; a learner's own list.
  certificateRegister: ["owner", "admin", "coordinator"],
  certificateDetail: ["owner", "admin", "coordinator"],
  myCertificates: ["learner"],
  // Stage 12.3: the reporting dashboard - managers only (NOT assessors); a learner's own report.
  reports: ["owner", "admin", "coordinator"],
  myReport: ["learner"],
  // Stage 12.6: "My exports" - managers only (the page lists the caller's own exports).
  reportExports: ["owner", "admin", "coordinator"],
};

const MANAGERS: MemberRole[] = ["owner", "admin", "coordinator"];
const ACTIONS: Record<keyof typeof TRAINING_ACTION_PERMISSIONS, MemberRole[]> = {
  createProgram: MANAGERS,
  updateProgram: MANAGERS,
  setProgramStatus: MANAGERS,
  createCourse: MANAGERS,
  updateCourse: MANAGERS,
  setCourseStatus: MANAGERS,
  moveCourse: MANAGERS,
  createModule: MANAGERS,
  updateModule: MANAGERS,
  setModuleStatus: MANAGERS,
  moveModule: MANAGERS,
  setMinimumHours: MANAGERS,
  addCourseRequirement: MANAGERS,
  addModuleRequirement: MANAGERS,
  removeRequirement: MANAGERS,
  // Stage 11.4
  setMinimumDuration: MANAGERS,
  setCategoryHours: MANAGERS,
  addAssessmentRequirement: MANAGERS,
  updateCertificateSettings: MANAGERS,
  issueCertificate: MANAGERS,
  // Stage 11.9
  revokeCertificate: MANAGERS,
  assignTrainer: MANAGERS,
  removeTrainer: MANAGERS,
  recordCompletion: ["owner", "admin", "coordinator", "assessor"],
  revokeCompletion: ["owner", "admin", "coordinator", "assessor"],
  createCohort: MANAGERS,
  updateCohort: MANAGERS,
  setCohortStatus: MANAGERS,
  enrollLearner: MANAGERS,
  withdrawEnrollment: MANAGERS,
  completeEnrollment: MANAGERS,
  approveHours: ["owner", "admin", "coordinator", "assessor"],
  rejectHours: ["owner", "admin", "coordinator", "assessor"],
  logHours: ["learner"],
  editHours: ["learner"],
  withdrawHours: ["learner"],
  assignReviewer: MANAGERS,
  revokeApproval: MANAGERS,
  createAssessment: MANAGERS,
  updateAssessment: MANAGERS,
  replaceAssessmentCriteria: MANAGERS,
  setAssessmentStatus: MANAGERS,
  recordAssessmentAttempt: ["owner", "admin", "coordinator", "assessor"],
  voidAssessmentAttempt: MANAGERS,
  updateMaterial: MANAGERS,
  archiveMaterial: MANAGERS,
};

describe("training page permissions", () => {
  it.each(Object.entries(PAGES))("%s page: only %j", (page, allowed) => {
    const permission = TRAINING_PAGE_PERMISSIONS[page as keyof typeof TRAINING_PAGE_PERMISSIONS];
    for (const role of MEMBER_ROLES) {
      expect(hasPermission(role, permission), `${role} on ${page}`).toBe(allowed.includes(role));
    }
  });
});

describe("training action permissions", () => {
  it.each(Object.entries(ACTIONS))("%s: only %j", (action, allowed) => {
    const permission =
      TRAINING_ACTION_PERMISSIONS[action as keyof typeof TRAINING_ACTION_PERMISSIONS];
    for (const role of MEMBER_ROLES) {
      expect(hasPermission(role, permission), `${role} on ${action}`).toBe(allowed.includes(role));
    }
  });

  it("learners can never review hours (their own or anyone's)", () => {
    expect(hasPermission("learner", TRAINING_ACTION_PERMISSIONS.approveHours)).toBe(false);
    expect(hasPermission("learner", TRAINING_ACTION_PERMISSIONS.rejectHours)).toBe(false);
  });
});

describe("training navigation", () => {
  it("staff see Programs, not My training; learners the opposite", () => {
    for (const role of ["owner", "admin", "coordinator", "assessor"] as const) {
      const keys = navItemsFor(role).map((i) => i.key);
      expect(keys).toContain("programs");
      expect(keys).toContain("cohorts");
      expect(keys).not.toContain("my-training");
    }
    const learner = navItemsFor("learner").map((i) => i.key);
    expect(learner).toContain("my-training");
    expect(learner).not.toContain("programs");
    expect(learner).not.toContain("cohorts");
  });

  it("Stage 11.10: the register only for managers, My certificates only for learners", () => {
    for (const role of ["owner", "admin", "coordinator", "assessor", "learner"] as const) {
      const keys = navItemsFor(role).map((i) => i.key);
      expect(keys.includes("certificates"), role).toBe(MANAGERS.includes(role));
      expect(keys.includes("my-certificates"), role).toBe(role === "learner");
    }
  });

  it("Stage 12.3: Reports only for managers, My report only for learners", () => {
    for (const role of ["owner", "admin", "coordinator", "assessor", "learner"] as const) {
      const keys = navItemsFor(role).map((i) => i.key);
      expect(keys.includes("reports"), role).toBe(MANAGERS.includes(role));
      expect(keys.includes("my-report"), role).toBe(role === "learner");
    }
  });
});
