import { describe, expect, it } from "vitest";
import { submitButtonState } from "@/app/org/[slug]/_training/action-form-state";

/**
 * Stage 10.8: the submit button rule of ActionForm (approve / reject / revoke use
 * lockAfterSuccess). The server and the database refuse a second decision on their own; this is
 * the user-friendly layer on top.
 */
describe("submitButtonState", () => {
  const idle = { status: "idle" as const };
  const success = { status: "success" as const };
  const error = { status: "error" as const };

  it("ready to submit: enabled, normal label", () => {
    expect(submitButtonState(idle, false, true, "Approve 30m")).toEqual({
      disabled: false,
      label: "Approve 30m",
    });
  });

  it("while the request runs: disabled, so repeated clicks cannot send it again", () => {
    for (const lock of [true, false]) {
      expect(submitButtonState(idle, true, lock, "Approve")).toEqual({
        disabled: true,
        label: "Working…",
      });
    }
  });

  it("after a successful decision with lockAfterSuccess: stays disabled and says Done", () => {
    expect(submitButtonState(success, false, true, "Approve")).toEqual({
      disabled: true,
      label: "Done",
    });
  });

  it("a failed decision never shows success, and the user can retry", () => {
    expect(submitButtonState(error, false, true, "Reject")).toEqual({
      disabled: false,
      label: "Reject",
    });
  });

  it("forms without lockAfterSuccess (e.g. edit) can be submitted again after success", () => {
    expect(submitButtonState(success, false, false, "Save changes")).toEqual({
      disabled: false,
      label: "Save changes",
    });
  });
});
