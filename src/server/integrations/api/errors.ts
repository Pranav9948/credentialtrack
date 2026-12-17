import "server-only";
import { databaseErrorCode } from "@/server/errors";
import { classifyProcessorError } from "../processor/classify";

/**
 * Errors of the external API (Stage 13.7): a fixed list of codes, statuses and messages.
 * Nothing the caller sent and no database text is ever copied into an answer.
 */
const CATALOGUE = {
  invalid_request: [400, "The request is not valid."],
  invalid_token: [401, "The access token is not valid."],
  insufficient_scope: [403, "This integration may not use this endpoint."],
  integration_disabled: [403, "This integration is not active."],
  organization_suspended: [403, "The organization is not active."],
  integration_needs_reassignment: [
    403,
    "An Owner or Admin must choose a new acting member for this integration.",
  ],
  event_type_not_allowed: [403, "This integration no longer accepts this type of event."],
  not_found: [404, "Not found."],
  cohort_not_found: [404, "The cohort was not found."],
  learner_not_found: [404, "The learner was not found."],
  event_not_replayable: [409, "Only failed events can be replayed."],
  event_changed: [409, "The event was replayed since you last read it. Check its status first."],
  event_payload_purged: [409, "The event's data was deleted, so it cannot be replayed."],
  event_replay_limit: [409, "This event has been replayed too many times."],
  enrollment_not_allowed: [409, "This learner cannot be enrolled in this cohort now."],
  request_in_progress: [409, "A request with this Idempotency-Key is still running."],
  payload_too_large: [413, "The body is larger than 64 KB."],
  unsupported_media_type: [415, "Send a JSON body with Content-Type: application/json."],
  invalid_body: [422, "The request body is not valid."],
  idempotency_key_reused: [422, "This Idempotency-Key was already used for a different request."],
  rate_limited: [429, "Too many requests for this integration. Please retry later."],
  internal_error: [500, "Something went wrong."],
  temporarily_unavailable: [
    503,
    "Please retry later. Repeat a POST request with the same Idempotency-Key.",
  ],
} as const satisfies Record<string, readonly [number, string]>;

export type ApiErrorCode = keyof typeof CATALOGUE;

const RETRY_AFTER: Partial<Record<ApiErrorCode, number>> = {
  request_in_progress: 1,
  temporarily_unavailable: 5,
};

/** A refusal with a safe answer. Thrown inside a transaction, it rolls everything back. */
export class ApiProblem extends Error {
  readonly status: number;
  readonly publicMessage: string;
  readonly retryAfterSeconds?: number;
  constructor(
    readonly code: ApiErrorCode,
    readonly options: { fields?: string[]; retryAfterSeconds?: number } = {},
  ) {
    super(code);
    this.name = "ApiProblem";
    [this.status, this.publicMessage] = CATALOGUE[code];
    this.retryAfterSeconds = options.retryAfterSeconds ?? RETRY_AFTER[code];
  }
}

/** Our own exception words, with the SQLSTATE they are raised with (0048-0055). */
const OWN_WORDS: Record<string, Record<string, ApiErrorCode>> = {
  "42501": {
    integration_not_found: "invalid_token",
    api_client_inactive: "invalid_token",
    integration_inactive: "integration_disabled",
    organization_inactive: "organization_suspended",
    scope_not_allowed: "insufficient_scope",
    acting_member_invalid: "integration_needs_reassignment",
    event_type_not_allowed: "event_type_not_allowed",
    // The acting member was reassigned between the snapshot and this transaction: retry.
    integration_context_mismatch: "temporarily_unavailable",
  },
  P0002: {
    event_not_found: "not_found",
    cohort_not_found: "cohort_not_found",
    learner_not_found: "learner_not_found",
  },
  "23514": {
    event_not_replayable: "event_not_replayable",
    event_payload_purged: "event_payload_purged",
    event_replay_limit: "event_replay_limit",
  },
  "22023": {
    invalid_cursor: "invalid_request",
    unknown_event_type: "event_not_replayable",
  },
};

const TRANSIENT = new Set([
  "db_serialization",
  "db_deadlock",
  "db_conflict",
  "db_unavailable",
  "lock_timeout",
  "statement_timeout",
]);

/**
 * The safe answer for a database error. Only the SQLSTATE and our own exact words are used.
 * `enrolling`: a check violation then comes from the enrollment guard trigger (cohort closed,
 * program archived); its human text is not copied.
 */
export function problemFromDatabase(error: unknown, enrolling = false): ApiProblem {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === "string" && typeof message === "string") {
    const words = Object.hasOwn(OWN_WORDS, code) ? OWN_WORDS[code] : undefined;
    if (words && Object.hasOwn(words, message)) {
      return new ApiProblem(
        words[message],
        message === "invalid_cursor" ? { fields: ["cursor"] } : {},
      );
    }
    if (enrolling && code === "23514") return new ApiProblem("enrollment_not_allowed");
  }
  return new ApiProblem(
    TRANSIENT.has(categoryOf(error)) ? "temporarily_unavailable" : "internal_error",
  );
}

/** A fixed word for the kind of error, e.g. db_unavailable, statement_timeout or internal. */
function categoryOf(error: unknown): string {
  // pg-pool: no connection became free, or none could be opened, in time.
  if (error instanceof Error && error.message === "timeout exceeded when trying to connect") {
    return "db_unavailable";
  }
  return classifyProcessorError(error).code;
}

const ERROR_TYPE = /^[A-Z][A-Za-z0-9]{0,50}(Error|Exception)$/;
/** Codes of Node.js (ECONNRESET) and of jose or Node.js (ERR_JWKS_TIMEOUT). */
const ERROR_CODE = /^(E[A-Z]{3,20}|ERR_[A-Z0-9_]{1,60})$/;

/**
 * What may be logged about an unexpected error: its kind, its class and its code. NEVER the
 * message, detail, stack or cause: they can hold tokens, keys, bodies or database values.
 */
export function safeErrorInfo(error: unknown) {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  const dbCode = databaseErrorCode(error);
  return {
    errorCategory: categoryOf(error),
    errorType:
      error instanceof Error && (error.name === "Error" || ERROR_TYPE.test(String(name)))
        ? error.name
        : "other",
    ...(typeof code === "string" && ERROR_CODE.test(code) ? { errorCode: code } : {}),
    ...(dbCode ? { dbCode } : {}),
  };
}
