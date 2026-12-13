import { describe, expect, it } from "vitest";
import {
  learnerAssessmentStep,
  marksText,
  requestStatusInfo,
  totalOf,
} from "@/app/org/[slug]/_training/assessment-request-format";
import { ASSESSMENT_REQUEST_STATUSES } from "@/server/db/schema";

/** Stage 13: the on-screen wording of a trainer-written assessment. No database. */
describe("assessment request wording", () => {
  it("every status has a label, a tone and a next-step hint for both viewers", () => {
    for (const status of ASSESSMENT_REQUEST_STATUSES) {
      for (const viewer of ["learner", "staff"] as const) {
        const info = requestStatusInfo(status, viewer);
        expect(info.label, `${status}/${viewer}`).not.toBe("");
        expect(info.hint, `${status}/${viewer}`).toMatch(/\.$/);
      }
    }
    expect(requestStatusInfo("questions_sent", "learner").label).toBe("Ready to answer");
    expect(requestStatusInfo("submitted", "staff").label).toBe("Ready to mark");
    expect(requestStatusInfo("passed", "learner").tone).toBe("success");
  });

  it("marks: shown only once marked; passing marks when known", () => {
    expect(marksText({ awardedMarks: null, totalMarks: 10, passMarks: 6 })).toBeNull();
    expect(marksText({ awardedMarks: 7, totalMarks: 10, passMarks: 6 })).toBe(
      "7 of 10 marks (passing marks: 6)",
    );
    expect(marksText({ awardedMarks: 0, totalMarks: 5, passMarks: null })).toBe("0 of 5 marks");
  });

  it("the learner's step: locked, can ask, open, passed", () => {
    const step = (ready: boolean, passed: boolean, status?: string) =>
      learnerAssessmentStep({
        ready,
        passed,
        latest: status ? { status: status as (typeof ASSESSMENT_REQUEST_STATUSES)[number] } : null,
      });
    expect(step(false, false)).toBe("locked");
    expect(step(true, false)).toBe("can_ask");
    for (const open of ["requested", "questions_sent", "submitted"]) {
      expect(step(true, false, open), open).toBe("open");
      expect(step(false, false, open), open).toBe("open");
    }
    expect(step(true, false, "failed")).toBe("can_ask"); // ask again after a fail
    expect(step(false, false, "failed")).toBe("locked"); // e.g. a course completion revoked
    expect(step(true, true, "passed")).toBe("passed");
  });

  it("running total of the marks typed so far (blank or invalid entries count as 0)", () => {
    expect(totalOf([])).toBe(0);
    expect(totalOf(["3", "4", 2])).toBe(9);
    expect(totalOf(["", "abc", "-2", "1.5", "5"])).toBe(5);
  });
});
