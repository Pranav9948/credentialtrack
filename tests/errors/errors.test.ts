import { describe, expect, it } from "vitest";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  RuleViolationError,
  UnauthenticatedError,
  ValidationError,
  databaseError,
  fromDatabaseError,
  toAppError,
  toErrorResponse,
} from "@/server/errors";
import { MemberActionError } from "@/server/orgs/members";
import { SlugTakenError } from "@/server/orgs/organizations";
import { AdminActionError } from "@/server/admin/organizations";

/** Shape of a Drizzle query error: message contains SQL + params, `cause` is the pg error. */
function drizzleError(pg: Record<string, unknown>) {
  return Object.assign(
    new Error(
      'Failed query: insert into "users" ("email","password") values ($1,$2)\nparams: priya@example.com,Sup3rS3cret!pw',
    ),
    { name: "DrizzleQueryError", cause: Object.assign(new Error(String(pg.message ?? "db")), pg) },
  );
}

describe("AppError types", () => {
  it.each([
    [new ValidationError(), "VALIDATION_FAILED", 400],
    [new UnauthenticatedError(), "UNAUTHENTICATED", 401],
    [new ForbiddenError(), "FORBIDDEN", 403],
    [new NotFoundError(), "NOT_FOUND", 404],
    [new ConflictError(), "CONFLICT", 409],
    [new RuleViolationError(), "RULE_VIOLATION", 422],
    [new InternalError(), "INTERNAL", 500],
  ])("%s has code %s and status %i", (error, code, status) => {
    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
  });

  it("the existing domain errors are AppErrors with unchanged messages", () => {
    expect(new MemberActionError("Only an owner can remove an owner.")).toMatchObject({
      code: "RULE_VIOLATION",
      message: "Only an owner can remove an owner.",
    });
    expect(new AdminActionError("Already suspended.")).toBeInstanceOf(AppError);
    const slug = new SlugTakenError();
    expect(slug).toBeInstanceOf(ConflictError);
    expect(slug.status).toBe(409);
    expect(slug.fieldErrors).toEqual({ slug: "That URL is already taken. Please choose another." });
  });
});

describe("databaseError (central extraction)", () => {
  it("unwraps Drizzle's error and returns code + constraint", () => {
    expect(
      databaseError(drizzleError({ code: "23505", constraint: "organizations_slug_key" })),
    ).toMatchObject({
      code: "23505",
      constraint: "organizations_slug_key",
    });
  });

  it("does not mistake Node.js system errors or app errors for database errors", () => {
    expect(databaseError(Object.assign(new Error("pipe"), { code: "EPIPE" }))).toBeNull();
    expect(databaseError(new ConflictError())).toBeNull();
    expect(databaseError(new Error("plain"))).toBeNull();
    expect(databaseError("not an error")).toBeNull();
  });
});

describe("fromDatabaseError (the one translator)", () => {
  it.each([
    ["23505", ConflictError, "That already exists."],
    ["23503", ValidationError, "A related record does not exist."],
    ["23502", ValidationError, "A required value is missing."],
    ["22P02", ValidationError, "A value has an invalid format."],
    ["23514", RuleViolationError, "That change is not allowed."],
    ["42501", ForbiddenError, "You do not have permission to make that change."],
    [
      "40P01",
      ConflictError,
      "The data was changed at the same time by someone else. Please try again.",
    ],
    [
      "40001",
      ConflictError,
      "The data was changed at the same time by someone else. Please try again.",
    ],
    ["57014", InternalError, "The request took too long. Please try again."],
  ])("%s -> %o", (code, type, message) => {
    const error = fromDatabaseError(drizzleError({ code }));
    expect(error).toBeInstanceOf(type);
    expect(error?.message).toBe(message);
  });

  it("shows our own safe guard messages, but never raw database text", () => {
    expect(
      fromDatabaseError(
        drizzleError({
          code: "23514",
          message: "An organization must keep at least one active owner",
        }),
      )?.message,
    ).toBe("An organization must keep at least one active owner.");
    expect(
      fromDatabaseError(
        drizzleError({
          code: "23514",
          message: 'new row for relation "users" violates check constraint "users_email_format"',
        }),
      )?.message,
    ).toBe("That change is not allowed.");
    expect(
      fromDatabaseError(
        drizzleError({
          code: "42501",
          message: 'new row violates row-level security policy for table "memberships"',
        }),
      )?.message,
    ).toBe("You do not have permission to make that change.");
  });

  it("returns null for non-database errors and unknown codes", () => {
    expect(fromDatabaseError(new Error("x"))).toBeNull();
    expect(fromDatabaseError(drizzleError({ code: "XX000" }))).toBeNull();
  });
});

describe("toErrorResponse never exposes internals", () => {
  const FORBIDDEN_FRAGMENTS = [
    "insert into",
    "params",
    "Sup3rS3cret",
    "priya@example.com",
    "organizations_slug_key",
    "row-level security",
    "users_email_format",
    "DrizzleQueryError",
  ];

  it.each([
    [
      "unique violation",
      drizzleError({ code: "23505", constraint: "organizations_slug_key" }),
      409,
      "CONFLICT",
    ],
    [
      "RLS refusal",
      drizzleError({
        code: "42501",
        message: 'new row violates row-level security policy for table "x"',
      }),
      403,
      "FORBIDDEN",
    ],
    [
      "check constraint",
      drizzleError({ code: "23514", message: 'violates check constraint "users_email_format"' }),
      422,
      "RULE_VIOLATION",
    ],
    ["unknown database error", drizzleError({ code: "XX000" }), 500, "INTERNAL"],
    [
      "plain bug",
      new TypeError("Cannot read properties of undefined (reading 'password') at Sup3rS3cret"),
      500,
      "INTERNAL",
    ],
    ["thrown string", "postgres://owner:Sup3rS3cret@db/credentialtrack", 500, "INTERNAL"],
  ])("%s -> %i %s with only safe fields", (_label, error, status, code) => {
    const { status: s, body } = toErrorResponse(error, "req-123456");
    expect(s).toBe(status);
    expect(body.error.code).toBe(code);
    expect(body.error.requestId).toBe("req-123456");
    expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId"]);
    const json = JSON.stringify(body);
    for (const fragment of FORBIDDEN_FRAGMENTS) expect(json).not.toContain(fragment);
    expect(json).not.toMatch(/\\n\s+at |\n\s+at /); // no stack frames (escaped or raw)
  });

  it("includes field errors for validation-style AppErrors", () => {
    const { status, body } = toErrorResponse(new SlugTakenError(), "req-123456");
    expect(status).toBe(409);
    expect(body.error.fieldErrors).toEqual({
      slug: "That URL is already taken. Please choose another.",
    });
  });

  it("keeps AppError messages as written (they are safe by design)", () => {
    expect(toAppError(new NotFoundError("Organization not found.")).message).toBe(
      "Organization not found.",
    );
    expect(toAppError(new Error("internal detail")).message).toBe(
      "Something went wrong. Please try again.",
    );
  });
});
