/**
 * Shared error system (Stage 6.1).
 *
 * - `AppError` (and its subclasses) are errors whose `message` is SAFE to show to users.
 *   Anything else is treated as internal: users only ever see a generic message.
 * - `fromDatabaseError` is the ONE place that translates PostgreSQL errors (raised through
 *   Drizzle) into AppErrors. Raw database messages contain SQL and query parameters and are
 *   never shown or logged.
 * - `toErrorResponse` builds the JSON error body used by route handlers (Step 6.2 API).
 */

export const ERROR_STATUS = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RULE_VIOLATION: 422,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  UNAVAILABLE: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export interface AppErrorOptions {
  cause?: unknown;
  /** Per-field messages for validation errors, e.g. { slug: "Already taken." }. */
  fieldErrors?: Record<string, string>;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly fieldErrors?: Record<string, string>;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.fieldErrors = options.fieldErrors;
  }
}

export class ValidationError extends AppError {
  constructor(message = "The request is invalid.", options?: AppErrorOptions) {
    super("VALIDATION_FAILED", message, options);
    this.name = "ValidationError";
  }
}

export class UnauthenticatedError extends AppError {
  constructor(message = "Please sign in.", options?: AppErrorOptions) {
    super("UNAUTHENTICATED", message, options);
    this.name = "UnauthenticatedError";
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "You do not have permission to do that.", options?: AppErrorOptions) {
    super("FORBIDDEN", message, options);
    this.name = "ForbiddenError";
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Not found.", options?: AppErrorOptions) {
    super("NOT_FOUND", message, options);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends AppError {
  constructor(message = "That conflicts with existing data.", options?: AppErrorOptions) {
    super("CONFLICT", message, options);
    this.name = "ConflictError";
  }
}

export class RuleViolationError extends AppError {
  constructor(message = "That change is not allowed.", options?: AppErrorOptions) {
    super("RULE_VIOLATION", message, options);
    this.name = "RuleViolationError";
  }
}

/** Too many requests in a short time (Stage 9.4 upload limits). */
export class RateLimitedError extends AppError {
  constructor(
    message = "Too many requests. Please wait a moment and try again.",
    options?: AppErrorOptions,
  ) {
    super("RATE_LIMITED", message, options);
    this.name = "RateLimitedError";
  }
}

/** A required service is turned off or not configured (e.g. file storage, Stage 9.4). */
export class UnavailableError extends AppError {
  constructor(message = "This feature is not available right now.", options?: AppErrorOptions) {
    super("UNAVAILABLE", message, options);
    this.name = "UnavailableError";
  }
}

export class InternalError extends AppError {
  constructor(message = "Something went wrong. Please try again.", options?: AppErrorOptions) {
    super("INTERNAL", message, options);
    this.name = "InternalError";
  }
}

// ----------------------------------------------------------------------- database errors

export interface DatabaseErrorInfo {
  /** PostgreSQL SQLSTATE, e.g. "23505". */
  code: string;
  constraint?: string;
  /** Raw database message - may contain SQL details. Never show or log it. */
  rawMessage?: string;
}

// 5-character SQLSTATE. No PostgreSQL class starts with "E", which excludes Node.js system
// error codes such as "EPIPE".
const SQLSTATE = /^[0-9A-DF-Z][0-9A-Z]{4}$/;

/** Extracts PostgreSQL error details, unwrapping Drizzle's `DrizzleQueryError` (`cause`). */
export function databaseError(error: unknown): DatabaseErrorInfo | null {
  for (let current = error, depth = 0; current && depth < 3; depth++) {
    const e = current as {
      code?: unknown;
      constraint?: unknown;
      message?: unknown;
      severity?: unknown;
      cause?: unknown;
    };
    if (typeof e.code === "string" && SQLSTATE.test(e.code)) {
      return {
        code: e.code,
        constraint: typeof e.constraint === "string" ? e.constraint : undefined,
        rawMessage: typeof e.message === "string" ? e.message : undefined,
      };
    }
    current = e.cause;
  }
  return null;
}

/** Just the SQLSTATE, or undefined. */
export function databaseErrorCode(error: unknown): string | undefined {
  return databaseError(error)?.code;
}

/**
 * Messages raised by our own guard triggers (drizzle/*.sql) that are safe and useful for
 * users, mapped to the exact text shown. Anything not listed gets a generic message.
 */
const SAFE_RULE_MESSAGES: Readonly<Record<string, string>> = {
  "An organization must keep at least one active owner":
    "An organization must keep at least one active owner.",
  "Invitations can be valid for at most 30 days": "Invitations can be valid for at most 30 days.",
  // Stage 6.5: app.cohorts_guard() (drizzle/0007_programs_cohorts.sql)
  "Archived programs cannot receive new cohorts": "Archived programs cannot receive new cohorts.",
  "A new cohort must start as planned or active": "A new cohort must start as planned or active.",
  "That cohort status change is not allowed": "That cohort status change is not allowed.",
  "Completed or cancelled cohorts cannot be changed":
    "Completed or cancelled cohorts cannot be changed.",
  // Stage 6.6: app.enrollments_guard() (drizzle/0008_enrollments.sql)
  "A new enrollment must be active": "A new enrollment must be active.",
  "Only learners can be enrolled": "Only learners can be enrolled.",
  "This cohort is not open for new enrollments": "This cohort is not open for new enrollments.",
  "Archived programs cannot receive new enrollments":
    "Archived programs cannot receive new enrollments.",
  "Completed or withdrawn enrollments cannot be changed":
    "Completed or withdrawn enrollments cannot be changed.",
  "Withdrawal details can only be set when withdrawing":
    "Withdrawal details can only be set when withdrawing.",
  // Stage 6.7: app.hour_entries_guard() and the hours_* functions (drizzle/0009_hour_entries.sql)
  "A new hour entry must be submitted": "A new hour entry must be submitted.",
  "Hours can only be logged for active enrollments in active cohorts":
    "Hours can only be logged for active enrollments in active cohorts.",
  "The activity date must be within the cohort dates and not in the future":
    "The activity date must be within the cohort dates and not in the future.",
  // Stage 10.8: say what happened and what to do (e.g. reviewed in another tab meanwhile).
  "Only submitted hour entries can be changed":
    "This entry has already been reviewed or withdrawn, so it can no longer be changed. Refresh the page to see its current status.",
  "A reason is required to reject hours": "Please give a reason for rejecting these hours.",
  // Stage 10.4: reviewers (drizzle/0021_hour_reviewers.sql)
  "The reviewer must be an active trainer of this cohort":
    "The reviewer must be an active trainer of this cohort.",
  "The reviewer can only be changed on its own": "The reviewer can only be changed on its own.",
  // Stage 10.5: revoking approvals (drizzle/0022_revoke_hour_approvals.sql)
  "Only approved hour entries can be revoked":
    "Only approved hours can be revoked. This entry may already have been revoked - refresh the page to see its current status.",
  "A reason is required to revoke an approval": "Please give a reason for revoking this approval.",
  "Hour entry details cannot be changed when revoking":
    "Hour entry details cannot be changed when revoking.",
  "Revocation reasons can only be set when revoking":
    "Revocation reasons can only be set when revoking.",
  "Review notes can only be set when reviewing": "Review notes can only be set when reviewing.",
  "Hour entry details cannot be changed when withdrawing or reviewing":
    "Hour entry details cannot be changed when withdrawing or reviewing.",
  "A review must approve or reject": "A review must approve or reject.",
  // Stage 7.4: app.courses_guard() / app.modules_guard() (drizzle/0011_courses_modules.sql)
  "A new course or module must be active": "A new course or module must be active.",
  "Archived programs cannot receive new or unarchived courses":
    "Archived programs cannot receive new or unarchived courses.",
  "Archived courses cannot receive new or unarchived modules":
    "Archived courses cannot receive new or unarchived modules.",
  // Stage 7.5: app.credential_requirements_guard() and the 0012 course/module guards
  "Removed requirements cannot be changed": "Removed requirements cannot be changed.",
  "A new requirement must be active": "A new requirement must be active.",
  "Archived programs cannot receive new requirements":
    "Archived programs cannot receive new requirements.",
  "Archived courses cannot be required": "Archived courses cannot be required.",
  "Archived modules cannot be required": "Archived modules cannot be required.",
  "This course is used by a credential requirement. Remove the requirement first":
    "This course is used by a credential requirement. Remove the requirement first.",
  "This module is used by a credential requirement. Remove the requirement first":
    "This module is used by a credential requirement. Remove the requirement first.",
  // Stage 7.6: app.cohort_trainers_guard() (drizzle/0013_cohort_trainers.sql)
  "Removed trainer assignments cannot be changed": "Removed trainer assignments cannot be changed.",
  "A new trainer assignment must be active": "A new trainer assignment must be active.",
  "Only active assessors can be assigned as trainers":
    "Only active assessors can be assigned as trainers.",
  "Trainers can only be assigned to planned or active cohorts":
    "Trainers can only be assigned to planned or active cohorts.",
  // Stage 8.2: app.completions_guard() (drizzle/0015_completions.sql)
  "A new completion must be active": "A new completion must be active.",
  "A completion must be for a course or a module": "A completion must be for a course or a module.",
  "Completions can only be recorded for active enrollments":
    "Completions can only be recorded for active enrollments.",
  "This course is not part of the cohort's program":
    "This course is not part of the cohort's program.",
  "Archived courses cannot be completed": "Archived courses cannot be completed.",
  "Archived modules cannot be completed": "Archived modules cannot be completed.",
  "Revoked completions cannot be changed": "Revoked completions cannot be changed.",
  "Completions of completed or withdrawn enrollments cannot be changed":
    "Completions of completed or withdrawn enrollments cannot be changed.",
  // Stage 9.2: app.materials_guard() (drizzle/0018_materials.sql)
  "A new material must start as a pending upload": "A new material must start as a pending upload.",
  "Archived programs cannot receive new materials":
    "Archived programs cannot receive new materials.",
  "Archived courses cannot receive new materials": "Archived courses cannot receive new materials.",
  "Archived modules cannot receive new materials": "Archived modules cannot receive new materials.",
  "The organization's storage limit has been reached":
    "Your organization's storage limit (2 GB) has been reached.",
  "Rejected materials cannot be changed": "Rejected materials cannot be changed.",
  "This material status change is not allowed": "This material status change is not allowed.",
};

/**
 * The ONE translation from PostgreSQL errors to AppErrors. Returns null for errors that are
 * not database errors (callers decide), never exposes raw database text.
 */
export function fromDatabaseError(error: unknown): AppError | null {
  const db = databaseError(error);
  if (!db) return null;
  const options = { cause: error };

  switch (db.code) {
    case "23505": // unique_violation
      return new ConflictError("That already exists.", options);
    case "23503": // foreign_key_violation
      return new ValidationError("A related record does not exist.", options);
    case "23502": // not_null_violation
      return new ValidationError("A required value is missing.", options);
    case "22P02": // invalid_text_representation (e.g. bad uuid)
    case "22007": // invalid_datetime_format
    case "22008": // datetime_field_overflow
    case "22003": // numeric_value_out_of_range
    case "22001": // string_data_right_truncation
      return new ValidationError("A value has an invalid format.", options);
    case "23514": // check_violation - our guard triggers and CHECK constraints
      return new RuleViolationError(
        (db.rawMessage && SAFE_RULE_MESSAGES[db.rawMessage]) ?? "That change is not allowed.",
        options,
      );
    case "42501": // insufficient_privilege - RLS refusals and guard triggers
      return new ForbiddenError("You do not have permission to make that change.", options);
    case "40001": // serialization_failure
    case "40P01": // deadlock_detected
      return new ConflictError(
        "The data was changed at the same time by someone else. Please try again.",
        options,
      );
    case "57014": // query_canceled (statement timeout)
      return new InternalError("The request took too long. Please try again.", options);
    default:
      return null;
  }
}

/** Any thrown value -> an AppError whose message is safe to show. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return fromDatabaseError(error) ?? new InternalError(undefined, { cause: error });
}

export interface ErrorResponseBody {
  error: {
    code: ErrorCode;
    message: string;
    requestId: string;
    fieldErrors?: Record<string, string>;
  };
}

/**
 * HTTP status + JSON body for an error. Only safe fields are included: never SQL, stack
 * traces, causes, constraint names or secrets.
 */
export function toErrorResponse(
  error: unknown,
  requestId: string,
): { status: number; body: ErrorResponseBody } {
  const app = toAppError(error);
  return {
    status: app.status,
    body: {
      error: {
        code: app.code,
        message: app.message,
        requestId,
        ...(app.fieldErrors ? { fieldErrors: app.fieldErrors } : {}),
      },
    },
  };
}
