import { readdirSync } from "node:fs";
import path from "node:path";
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
  myTraining: ["learner"],
  // Stage 13: trainer-written assessments (staff list), the learner's own assessment, and every
  // member's own notifications.
  assessmentRequests: ["owner", "admin", "coordinator", "assessor"],
  myAssessment: ["learner"],
  notifications: ["owner", "admin", "coordinator", "assessor", "learner"],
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
  setProgramAssessor: MANAGERS,
  setProgramStatus: MANAGERS,
  createCourse: MANAGERS,
  updateCourse: MANAGERS,
  setCourseStatus: MANAGERS,
  moveCourse: MANAGERS,
  createModule: MANAGERS,
  updateModule: MANAGERS,
  setModuleStatus: MANAGERS,
  moveModule: MANAGERS,
  addCourseRequirement: MANAGERS,
  addModuleRequirement: MANAGERS,
  removeRequirement: MANAGERS,
  // Stage 11.4
  addTrainerAssessmentRequirement: MANAGERS,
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
  // Stage 13: learners ask and answer; staff who assess send questions and mark.
  requestAssessment: ["learner"],
  submitAssessmentAnswers: ["learner"],
  sendAssessmentQuestions: ["owner", "admin", "coordinator", "assessor"],
  markAssessmentAnswers: ["owner", "admin", "coordinator", "assessor"],
  markNotificationsRead: ["owner", "admin", "coordinator", "assessor", "learner"],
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

  it("no training-hours pages or actions exist any more (drizzle/0043)", () => {
    const names = [
      ...Object.keys(TRAINING_PAGE_PERMISSIONS),
      ...Object.keys(TRAINING_ACTION_PERMISSIONS),
    ];
    expect(names.filter((n) => /hour|reviewer|revokeApproval/i.test(n))).toEqual([]);
  });

  it("no page or API route for training hours exists (a request is a plain 404)", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else files.push(path.relative(process.cwd(), p).split(path.sep).join("/"));
      }
    };
    walk(path.join(process.cwd(), "src/app"));
    expect(files.filter((f) => /\/(hours|my-hours|audit)(\/|$)/.test(f))).toEqual([]);
    expect(files.length).toBeGreaterThan(50); // the walk really read the app folder
  });

  it("learners can never record or revoke completions (practicals are staff-only)", () => {
    expect(hasPermission("learner", TRAINING_ACTION_PERMISSIONS.recordCompletion)).toBe(false);
    expect(hasPermission("learner", TRAINING_ACTION_PERMISSIONS.revokeCompletion)).toBe(false);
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
