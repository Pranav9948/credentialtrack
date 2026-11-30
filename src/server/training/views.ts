import "server-only";
import type { OrgAccess } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { NotFoundError } from "@/server/errors";
import { listMembersForApi, type ApiMember } from "@/server/orgs/members";
import { COHORT_TRANSITIONS, getCohort, listCohorts, type Cohort } from "./cohorts";
import {
  listCohortEnrollments,
  listMyEnrollments,
  type Enrollment,
  type MyEnrollment,
} from "./enrollments";
import {
  listCohortHours,
  listMyHours,
  totalsOf,
  type HourEntry,
  type HourTotals,
  type StaffHourEntry,
} from "./hours";
import { getProgram, type Program } from "./programs";
import { idParam } from "./common";
import { getCourse, listCourses } from "./courses";
import { listModules } from "./modules";
import { listRequirementOptions, listRequirements } from "./requirements";
import { listCohortTrainers, listTrainerCandidates, type CohortTrainer } from "./trainers";

/** A malformed id in the URL is "not found", like an unknown one (never a database error). */
function validId(id: string, what: string): string {
  if (!idParam.safeParse(id).success) throw new NotFoundError(`${what} not found.`);
  return id;
}

/**
 * Page data for the training screens (Stage 7.3). Only composes the Stage 6 services - every
 * rule stays in them (and in the database). The `can*` flags only decide which buttons to show;
 * every action checks its permission again on the server.
 */

export async function getProgramPageData(actor: OrgAccess, programId: string) {
  const program = await getProgram(actor, validId(programId, "Program"));
  const [cohorts, courseList, requirements, requirementOptions] = await Promise.all([
    listCohorts(actor, programId),
    listCourses(actor, programId),
    listRequirements(actor, programId),
    listRequirementOptions(actor, programId),
  ]);
  return {
    program,
    cohorts,
    courses: courseList,
    requirements,
    requirementOptions,
    canManageProgram: hasPermission(actor.role, "programs:manage"),
    canManageCohorts: hasPermission(actor.role, "cohorts:manage"),
  };
}

export async function getCoursePageData(actor: OrgAccess, courseId: string) {
  const course = await getCourse(actor, validId(courseId, "Course"));
  const [program, moduleList] = await Promise.all([
    getProgram(actor, course.programId),
    listModules(actor, courseId),
  ]);
  return {
    course,
    program,
    modules: moduleList,
    canManage: hasPermission(actor.role, "programs:manage"),
  };
}

export interface CohortPageData {
  cohort: Cohort;
  program: Program;
  enrollments: Enrollment[];
  /** Learners that can be picked in the enrol selector (active learners not actively enrolled). */
  candidates: ApiMember[];
  /** planned/active cohort of an active program: the service accepts new enrollments. */
  openForEnrollment: boolean;
  /** Status changes the service allows from the current status. */
  nextStatuses: readonly Cohort["status"][];
  trainers: CohortTrainer[];
  /** Active assessors not yet assigned (only loaded for cohorts:manage). */
  trainerCandidates: { userId: string; name: string; email: string | null }[];
  canManageCohort: boolean;
  canEnroll: boolean;
  canReviewHours: boolean;
}

export async function getCohortPageData(
  actor: OrgAccess,
  cohortId: string,
): Promise<CohortPageData> {
  const cohort = await getCohort(actor, validId(cohortId, "Cohort"));
  const [program, enrollments] = await Promise.all([
    getProgram(actor, cohort.programId),
    listCohortEnrollments(actor, cohortId),
  ]);
  const canManageCohort = hasPermission(actor.role, "cohorts:manage");
  const [trainers, trainerCandidates] = await Promise.all([
    listCohortTrainers(actor, cohortId),
    canManageCohort ? listTrainerCandidates(actor, cohortId) : Promise.resolve([]),
  ]);
  const canEnroll = hasPermission(actor.role, "learners:enroll");
  const openForEnrollment =
    (cohort.status === "planned" || cohort.status === "active") && program.status === "active";
  let candidates: ApiMember[] = [];
  if (canEnroll && openForEnrollment) {
    const enrolled = new Set(enrollments.filter((e) => e.status === "active").map((e) => e.userId));
    candidates = (await listMembersForApi(actor, "learner")).filter(
      (m) => m.status === "active" && !enrolled.has(m.userId),
    );
  }
  return {
    cohort,
    program,
    enrollments,
    candidates,
    openForEnrollment,
    nextStatuses: COHORT_TRANSITIONS[cohort.status],
    trainers,
    trainerCandidates,
    canManageCohort,
    canEnroll,
    canReviewHours: hasPermission(actor.role, "hours:approve"),
  };
}

export interface LearnerTotals extends HourTotals {
  enrollmentId: string;
  learner: Enrollment["learner"];
  status: Enrollment["status"];
}

export interface HoursReviewData {
  cohort: Cohort;
  program: Program;
  /** Submitted entries waiting for review, oldest first. */
  queue: StaffHourEntry[];
  /** Approved and rejected entries, most recently reviewed first. */
  reviewed: StaffHourEntry[];
  /** Per enrollment: approved and pending (submitted) minutes. */
  totals: LearnerTotals[];
  cohortTotals: HourTotals;
}

export async function getHoursReviewData(
  actor: OrgAccess,
  cohortId: string,
): Promise<HoursReviewData> {
  const cohort = await getCohort(actor, validId(cohortId, "Cohort"));
  const [program, enrollments, queue, approved, rejected] = await Promise.all([
    getProgram(actor, cohort.programId),
    listCohortEnrollments(actor, cohortId),
    listCohortHours(actor, cohortId, "submitted"),
    listCohortHours(actor, cohortId, "approved"),
    listCohortHours(actor, cohortId, "rejected"),
  ]);
  const counted = [...queue, ...approved];
  const totals = enrollments.map((e) => ({
    enrollmentId: e.id,
    learner: e.learner,
    status: e.status,
    ...totalsOf(counted.filter((h) => h.enrollmentId === e.id)),
  }));
  const reviewed = [...approved, ...rejected].sort(
    (a, b) => (b.reviewedAt?.getTime() ?? 0) - (a.reviewedAt?.getTime() ?? 0),
  );
  return { cohort, program, queue, reviewed, totals, cohortTotals: totalsOf(counted) };
}

export interface MyTrainingItem extends MyEnrollment {
  /** null when the hours are not visible any more (e.g. from an earlier membership). */
  hours: { entries: HourEntry[]; totals: HourTotals } | null;
  /** The service accepts new hours: active enrollment in an active cohort. */
  canLog: boolean;
}

export async function getMyTrainingData(actor: OrgAccess): Promise<MyTrainingItem[]> {
  const enrollments = await listMyEnrollments(actor);
  return Promise.all(
    enrollments.map(async (e) => {
      let hours: MyTrainingItem["hours"] = null;
      try {
        hours = await listMyHours(actor, e.id);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
      return {
        ...e,
        hours,
        canLog: e.status === "active" && e.cohort?.status === "active" && hours !== null,
      };
    }),
  );
}
