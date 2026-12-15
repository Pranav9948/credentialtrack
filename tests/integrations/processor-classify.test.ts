import { describe, expect, it } from "vitest";
import { classifyProcessorError } from "@/server/integrations/processor/classify";

/** Stage 13.5: error classification (design 11.1 as decided in D2). */
const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });

describe("classifyProcessorError", () => {
  it.each([
    ["42501", "claim_invalid", "claim_lost"],
    ["42501", "integration_inactive", "retryable"],
    ["42501", "organization_inactive", "retryable"],
    ["42501", "integration_not_found", "retryable"],
    ["42501", "acting_member_invalid", "retryable"],
    ["42501", "scope_not_allowed", "permanent"],
    ["42501", "event_type_not_allowed", "permanent"],
    ["22023", "invalid_payload", "permanent"],
    ["22023", "wrong_handler", "permanent"],
    ["22023", "unknown_event_type", "permanent"],
    ["P0002", "cohort_not_found", "permanent"],
    ["P0002", "learner_not_found", "permanent"],
  ])("%s %s -> %s with that code", (state, word, kind) => {
    expect(classifyProcessorError(pgError(state, word))).toEqual({
      kind,
      code: word,
      sqlstate: state,
    });
  });

  it.each([
    ["23514", "business_rule"],
    ["23503", "data_invalid"],
    ["23502", "data_invalid"],
    ["22P02", "data_invalid"],
  ])("%s -> permanent %s (the human message is not used)", (state, code) => {
    const c = classifyProcessorError(pgError(state, "This cohort is not open for new enrollments"));
    expect(c).toEqual({ kind: "permanent", code, sqlstate: state });
  });

  it.each([
    ["40001", "db_serialization"],
    ["40P01", "db_deadlock"],
    ["55P03", "lock_timeout"],
    ["57014", "statement_timeout"],
    ["57P01", "db_unavailable"],
    ["57P02", "db_unavailable"],
    ["57P03", "db_unavailable"],
    ["53300", "db_unavailable"],
    ["53200", "db_unavailable"],
    ["08006", "db_unavailable"],
    ["08001", "db_unavailable"],
    ["23505", "db_conflict"],
  ])("%s -> retryable %s", (state, code) => {
    expect(classifyProcessorError(pgError(state, "some text"))).toEqual({
      kind: "retryable",
      code,
      sqlstate: state,
    });
  });

  it("our words are trusted only with their own SQLSTATE", () => {
    // claim_invalid raised with another state is not a lost claim.
    expect(classifyProcessorError(pgError("22023", "claim_invalid"))).toMatchObject({
      kind: "permanent",
      code: "invalid_input",
    });
    // A 42501 we did not raise (permission denied after a bad deployment): retry, bounded.
    expect(classifyProcessorError(pgError("42501", "permission denied for function x"))).toEqual({
      kind: "retryable",
      code: "internal",
      sqlstate: "42501",
    });
    expect(classifyProcessorError(pgError("XX000", "completion_mismatch"))).toEqual({
      kind: "retryable",
      code: "internal",
      sqlstate: "XX000",
    });
    // Prototype keys are not codes.
    expect(classifyProcessorError(pgError("42501", "constructor")).code).toBe("internal");
  });

  it("connection errors without a SQLSTATE are retryable", () => {
    for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"]) {
      expect(classifyProcessorError(pgError(code, "socket"))).toEqual({
        kind: "retryable",
        code: "db_unavailable",
      });
    }
    for (const message of [
      "Connection terminated unexpectedly",
      "Connection terminated due to connection timeout",
      "timeout expired",
    ]) {
      expect(classifyProcessorError(new Error(message)).code).toBe("db_unavailable");
    }
  });

  it("anything unknown is retryable 'internal' (bounded by max_attempts, then dead letter)", () => {
    for (const error of [new Error("boom"), "text", null, undefined, 42, { code: 5 }]) {
      expect(classifyProcessorError(error)).toEqual({ kind: "retryable", code: "internal" });
    }
  });

  it("every code is a valid stored error code", () => {
    const samples = [
      pgError("42501", "claim_invalid"),
      pgError("23514", "x"),
      pgError("40001", "x"),
      pgError("ZZZZZ", "x"),
      new Error("x"),
    ];
    for (const e of samples) {
      expect(classifyProcessorError(e).code).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    }
  });
});
