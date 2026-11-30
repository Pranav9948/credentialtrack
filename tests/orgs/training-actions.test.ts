import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  completeEnrollmentAction,
  createCohortAction,
  createProgramAction,
  enrollLearnerAction,
  logHoursAction,
  rejectHoursAction,
  setCohortStatusAction,
  updateProgramAction,
} from "@/app/org/[slug]/_training/actions";
import { checkOrgPermission } from "@/server/authz/org-access";
import { RuleViolationError } from "@/server/errors";
import { createCohort, updateCohort } from "@/server/training/cohorts";
import { completeEnrollment, enrollLearner } from "@/server/training/enrollments";
import { logHours, reviewHours } from "@/server/training/hours";
import { createProgram, updateProgram } from "@/server/training/programs";

vi.mock("@/server/authz/org-access", () => ({ checkOrgPermission: vi.fn() }));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));
const logError = vi.fn();
vi.mock("@/server/log/request", () => ({
  requestLogger: vi.fn(async () => ({ error: logError })),
}));
vi.mock("@/server/training/programs", async (orig) => ({
  ...(await orig<typeof import("@/server/training/programs")>()),
  createProgram: vi.fn(),
  updateProgram: vi.fn(),
}));
vi.mock("@/server/training/cohorts", async (orig) => ({
  ...(await orig<typeof import("@/server/training/cohorts")>()),
  createCohort: vi.fn(),
  updateCohort: vi.fn(),
}));
vi.mock("@/server/training/enrollments", async (orig) => ({
  ...(await orig<typeof import("@/server/training/enrollments")>()),
  enrollLearner: vi.fn(),
  completeEnrollment: vi.fn(),
  withdrawEnrollment: vi.fn(),
}));
vi.mock("@/server/training/hours", async (orig) => ({
  ...(await orig<typeof import("@/server/training/hours")>()),
  logHours: vi.fn(),
  reviewHours: vi.fn(),
  editMyHours: vi.fn(),
  withdrawMyHours: vi.fn(),
}));

const ACCESS = {
  user: { id: "00000000-0000-4000-8000-0000000000a2", sub: "s", email: "a@x.example", name: "A" },
  org: { id: "00000000-0000-4000-8000-000000001001", slug: "northwind", name: "Northwind" },
  role: "coordinator" as const,
};
const ID = "00000000-0000-4000-8000-00000000ab01";
const idle = { status: "idle" as const };
const fd = (fields: Record<string, string> = {}) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

beforeEach(() => {
  vi.mocked(checkOrgPermission)
    .mockReset()
    .mockResolvedValue({ status: "ok", ...ACCESS });
  for (const fn of [createProgram, updateProgram, createCohort, updateCohort, enrollLearner]) {
    vi.mocked(fn).mockReset();
  }
  vi.mocked(completeEnrollment).mockReset();
  vi.mocked(logHours).mockReset();
  vi.mocked(reviewHours).mockReset();
  logError.mockReset();
});

describe("permission is re-checked on the server", () => {
  it("each action asks for its own permission on the slug from the URL", async () => {
    await createProgramAction("northwind", idle, fd({ name: "P" }));
    expect(checkOrgPermission).toHaveBeenLastCalledWith("northwind", "programs:manage");
    await createCohortAction("northwind", ID, idle, fd());
    expect(checkOrgPermission).toHaveBeenLastCalledWith("northwind", "cohorts:manage");
    await enrollLearnerAction("northwind", ID, idle, fd());
    expect(checkOrgPermission).toHaveBeenLastCalledWith("northwind", "learners:enroll");
    await rejectHoursAction("northwind", ID, idle, fd());
    expect(checkOrgPermission).toHaveBeenLastCalledWith("northwind", "hours:approve");
    await logHoursAction("northwind", ID, idle, fd());
    expect(checkOrgPermission).toHaveBeenLastCalledWith("northwind", "hours:submit-own");
  });

  it("forbidden: a friendly message and the service is never called", async () => {
    vi.mocked(checkOrgPermission).mockResolvedValue({ status: "forbidden" });
    expect(await createProgramAction("northwind", idle, fd({ name: "P" }))).toEqual({
      status: "error",
      message: "You do not have permission to manage programs.",
    });
    expect(await rejectHoursAction("northwind", ID, idle, fd({ note: "x" }))).toMatchObject({
      message: "You do not have permission to review hours.",
    });
    expect(await logHoursAction("northwind", ID, idle, fd())).toMatchObject({
      message: "Only learners can log their own hours.",
    });
    expect(createProgram).not.toHaveBeenCalled();
    expect(reviewHours).not.toHaveBeenCalled();
    expect(logHours).not.toHaveBeenCalled();
  });

  it("another organization (not a member) looks like a missing one", async () => {
    vi.mocked(checkOrgPermission).mockResolvedValue({ status: "not-found" });
    expect(await updateProgramAction("other", ID, idle, fd({ name: "P" }))).toEqual({
      status: "error",
      message: "Organization not found.",
    });
    expect(updateProgram).not.toHaveBeenCalled();
  });

  it("signed out: redirected to sign in", async () => {
    vi.mocked(checkOrgPermission).mockResolvedValue({ status: "unauthenticated" });
    await expect(createProgramAction("northwind", idle, fd({ name: "P" }))).rejects.toThrow(
      "REDIRECT:/auth/login?returnTo=%2Forg%2Fnorthwind",
    );
  });

  it("a tampered (non-uuid) bound id is refused before the service", async () => {
    expect(await completeEnrollmentAction("northwind", "not-a-uuid")).toEqual({
      status: "error",
      message: "Invalid request.",
    });
    expect(completeEnrollment).not.toHaveBeenCalled();
  });
});

describe("friendly form errors", () => {
  it("rejecting hours requires a note", async () => {
    const result = await rejectHoursAction("northwind", ID, idle, fd({ note: "   " }));
    expect(result).toMatchObject({
      status: "error",
      message: "Please give a reason.",
      fieldErrors: { note: "Please give a reason." },
    });
    expect(reviewHours).not.toHaveBeenCalled();
  });

  it("a rejection note is passed to the review service", async () => {
    await rejectHoursAction("northwind", ID, idle, fd({ note: " Wrong date " }));
    expect(reviewHours).toHaveBeenCalledWith(
      expect.objectContaining({ org: ACCESS.org }),
      ID,
      "rejected",
      "Wrong date",
    );
  });

  it("hours: minutes must be a whole number in range", async () => {
    const r = await logHoursAction(
      "northwind",
      ID,
      idle,
      fd({ activityDate: "2026-11-01", minutes: "abc", description: "x" }),
    );
    expect(r.fieldErrors?.minutes).toBe("Minutes must be a whole number.");
    const big = await logHoursAction(
      "northwind",
      ID,
      idle,
      fd({ activityDate: "2026-11-01", minutes: "900", description: "x" }),
    );
    expect(big.fieldErrors?.minutes).toBe("Minutes must be at most 720 (12 hours).");
    expect(logHours).not.toHaveBeenCalled();
  });

  it("cohort: end date before start date is a field error", async () => {
    const r = await createCohortAction(
      "northwind",
      ID,
      idle,
      fd({ name: "C", startDate: "2026-12-10", endDate: "2026-12-01" }),
    );
    expect(r.fieldErrors?.endDate).toBe("End date cannot be before the start date.");
    expect(createCohort).not.toHaveBeenCalled();
  });

  it("a business-rule refusal from the service is shown as is", async () => {
    vi.mocked(createCohort).mockRejectedValue(
      new RuleViolationError("Archived programs cannot receive new cohorts."),
    );
    expect(
      await createCohortAction(
        "northwind",
        ID,
        idle,
        fd({ name: "C", startDate: "2026-12-01", endDate: "2026-12-10" }),
      ),
    ).toMatchObject({ status: "error", message: "Archived programs cannot receive new cohorts." });
  });

  it("a service field error (e.g. not-allowed status change) is kept", async () => {
    vi.mocked(updateCohort).mockRejectedValue(
      new RuleViolationError("That cohort status change is not allowed.", {
        fieldErrors: { status: "A planned cohort can only become: active or cancelled." },
      }),
    );
    expect(await setCohortStatusAction("northwind", ID, "completed")).toEqual({
      status: "error",
      message: "That cohort status change is not allowed.",
      fieldErrors: { status: "A planned cohort can only become: active or cancelled." },
    });
  });

  it("a database guard refusal gets its safe message (never raw database text)", async () => {
    vi.mocked(enrollLearner).mockRejectedValue(
      Object.assign(new Error("This cohort is not open for new enrollments"), { code: "23514" }),
    );
    expect(await enrollLearnerAction("northwind", ID, idle, fd({ userId: ID }))).toMatchObject({
      status: "error",
      message: "This cohort is not open for new enrollments.",
    });
  });

  it("an unexpected error: generic message, logged", async () => {
    vi.mocked(createProgram).mockRejectedValue(new Error("boom: secret details"));
    expect(await createProgramAction("northwind", idle, fd({ name: "P" }))).toEqual({
      status: "error",
      message: "Something went wrong. Please try again.",
    });
    expect(logError).toHaveBeenCalledOnce();
  });

  it("success: the service message is returned", async () => {
    vi.mocked(createProgram).mockResolvedValue({ name: "Forklift Safety" } as never);
    expect(await createProgramAction("northwind", idle, fd({ name: "Forklift Safety" }))).toEqual({
      status: "success",
      message: 'Program "Forklift Safety" created.',
    });
    expect(createProgram).toHaveBeenCalledWith(expect.anything(), {
      name: "Forklift Safety",
      code: undefined,
      description: undefined,
    });
  });
});
