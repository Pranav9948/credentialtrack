import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { queryObject } from "@/server/api/validation";
import { INTEGRATION_EVENT_TYPES, MEMBER_ROLES, type IntegrationScope } from "@/server/db/schema";
import { logger } from "@/server/log/logger";
import { DEFAULT_RATE_LIMITS, checkRateLimit } from "../edge/policy";
import type { EdgeStore } from "../edge/store";
import type { HeaderReader } from "../webhooks/signature";
import { accessProblem, effectiveScopes, type AuthorizationSnapshot } from "./access";
import { ApiProblem, problemFromDatabase, safeErrorInfo } from "./errors";
import { API_ROUTES, isApiRouteKey, type ApiRouteKey } from "./routes";
import {
  CommitUnknownError,
  type ApiContext,
  type ApiStore,
  type ApiTransaction,
  type CertificateItem,
  type EnrollmentItem,
  type EventSummary,
  type MemberItem,
} from "./store";

/**
 * The external API (Stage 13.7, docs/stage-13.7-implementation-plan.md). Framework-free; in AWS
 * it runs in the API Lambda behind API Gateway and the token authorizer (13.8).
 *
 * Order: route -> caller from the authorizer -> token expiry -> access from PostgreSQL -> rate limit ->
 * validation -> one transaction, in which the database functions check access again.
 *
 * Writes (`Idempotency-Key` required) do everything in ONE transaction:
 *   1. begin the key: a simultaneous request with the same key waits here;
 *   2. read the access again, now that the integration is locked: no stored answer is returned
 *      to a caller that may no longer use this route;
 *   3. same key and request: the stored answer; different request: 422;
 *   4. make the change (a replay locks the event);
 *   5. read the access once more, because step 4 may have waited (an organization can be
 *      suspended meanwhile);
 *   6. store the answer and commit.
 * Any refusal rolls all of it back, the key included, so only successes are ever stored.
 */
export const MAX_BODY_BYTES = 64 * 1024;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,100}$/; // also checked by the database
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ApiRequest {
  /** The matched route of API Gateway, e.g. "GET /v1/events/{eventId}". */
  routeKey: string;
  pathParameters: Record<string, string | undefined>;
  query: URLSearchParams;
  headers: HeaderReader;
  rawBody: Uint8Array;
  /** The authorizer's result. NEVER taken from headers. `expiresAt`: seconds since 1970. */
  caller: { clientId: string; scopes: string[]; expiresAt: number } | null;
  requestId: string;
}

export interface ApiResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface ApiServiceDeps {
  store: ApiStore;
  /** Rate limits. Required: there is no "no limit" mode. */
  edge: EdgeStore;
  limits?: { api_read: number; api_write: number };
  now?: () => number;
}

// ---------------------------------------------------------------------------- validation
const uuid = z
  .string()
  .regex(UUID)
  .transform((v) => v.toLowerCase());
const page = {
  cursor: uuid.optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/)
    .transform(Number)
    .refine((n) => n <= 100)
    .optional(),
};
const EVENT_STATUSES = [
  "pending",
  "processing",
  "retrying",
  "succeeded",
  "failed",
  "dead_lettered",
] as const;

const QUERIES = {
  none: z.strictObject({}),
  events: z.strictObject({
    status: z.enum(EVENT_STATUSES).optional(),
    type: z.enum(INTEGRATION_EVENT_TYPES).optional(),
    ...page,
  }),
  members: z.strictObject({ role: z.enum(MEMBER_ROLES).optional(), ...page }),
  enrollments: z.strictObject({ cohortId: uuid.optional(), ...page }),
  certificates: z.strictObject({
    status: z.enum(["valid", "revoked"]).optional(),
    issuedSince: z.iso
      .datetime({ offset: true })
      .refine((v) => new Date(v).getUTCFullYear() >= 1900)
      .transform((v) => new Date(v).toISOString())
      .optional(),
    ...page,
  }),
};
const replayBody = z.strictObject({ expectedReplayCount: z.int().min(0).max(100).optional() });
const enrollBody = z.strictObject({ cohortId: uuid, learnerId: uuid });

/** Names of the fields with a problem. Names the caller made up are not repeated. */
function fieldsOf(error: z.ZodError, known: string[]): string[] {
  const names = error.issues.map((i) => String(i.path[0] ?? "_"));
  return [...new Set(names.map((n) => (known.includes(n) ? n : "_")))];
}

function parseQuery<S extends z.ZodObject>(schema: S, query: URLSearchParams): z.output<S> {
  const result = schema.safeParse(queryObject(query));
  if (result.success) return result.data;
  throw new ApiProblem("invalid_request", {
    fields: fieldsOf(result.error, Object.keys(schema.shape)),
  });
}

function parseBody<S extends z.ZodObject>(
  schema: S,
  request: ApiRequest,
  options: { optional: boolean },
): z.output<S> {
  if (request.rawBody.byteLength > MAX_BODY_BYTES) throw new ApiProblem("payload_too_large");
  let input: unknown = {};
  if (request.rawBody.byteLength > 0 || !options.optional) {
    const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") throw new ApiProblem("unsupported_media_type");
    try {
      input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(request.rawBody));
    } catch {
      throw new ApiProblem("invalid_request", { fields: ["body"] });
    }
  }
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new ApiProblem("invalid_body", {
    fields: fieldsOf(result.error, Object.keys(schema.shape)),
  });
}

/** An id in the path. A malformed one is answered like an unknown one. */
function pathId(request: ApiRequest, name: string): string {
  const value = request.pathParameters[name] ?? "";
  if (!UUID.test(value)) throw new ApiProblem("not_found");
  return value.toLowerCase();
}

function idempotencyKey(request: ApiRequest): string {
  const key = request.headers.get("idempotency-key") ?? "";
  if (!IDEMPOTENCY_KEY.test(key)) {
    throw new ApiProblem("invalid_request", { fields: ["Idempotency-Key"] });
  }
  return key;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

// ------------------------------------------------------------------------------- service
interface Answer {
  status: number;
  body: unknown;
  /** Safe extra log fields (ids and counts). */
  log?: Record<string, unknown>;
  stored?: boolean;
}

/** The authorized caller of one request. */
interface Caller {
  context: ApiContext;
  snapshot: AuthorizationSnapshot;
  tokenScopes: string[];
}

interface Write {
  /** Method and REAL path (ids included): part of what the key stands for. */
  methodPath: string;
  /** The validated input, with the fields in a fixed order. */
  input: unknown[];
  scopes: IntegrationScope[];
  enrolling?: boolean;
  run(tx: ApiTransaction): Promise<Answer>;
}

export interface ApiService {
  handle(request: ApiRequest): Promise<ApiResponse>;
}

export function createApiService(deps: ApiServiceDeps): ApiService {
  const now = deps.now ?? Date.now;
  const limits = deps.limits ?? DEFAULT_RATE_LIMITS;
  const log = logger.child({ component: "external-api" });

  const read = (caller: Caller, run: (tx: ApiTransaction) => Promise<Answer>) =>
    deps.store.transaction(caller.context, run);

  async function list<T>(
    caller: Caller,
    query: { cursor?: string; limit?: number },
    idOf: (item: T) => string,
    run: (tx: ApiTransaction, page: { after: string | null; limit: number }) => Promise<T[]>,
  ): Promise<Answer> {
    const limit = query.limit ?? 50;
    const items = await deps.store.transaction(caller.context, (tx) =>
      run(tx, { after: query.cursor ?? null, limit }),
    );
    // A full page may have a next one (which can turn out empty).
    const nextCursor = items.length === limit ? idOf(items[items.length - 1]) : null;
    return {
      status: 200,
      body: { data: items, meta: { nextCursor } },
      log: { count: items.length },
    };
  }

  async function write(caller: Caller, key: string, w: Write): Promise<Answer> {
    const { clientId } = caller.context;
    const requestHash = sha256(JSON.stringify([w.methodPath, w.input]));
    const checkAccess = async (tx: ApiTransaction) => {
      const problem = accessProblem(await tx.snapshot(clientId), caller.tokenScopes, w.scopes);
      if (problem) throw new ApiProblem(problem);
    };
    return deps.store.transaction(caller.context, async (tx) => {
      const begun = await tx.beginKey(key, w.methodPath, requestHash);
      await checkAccess(tx);
      if (begun.state === "mismatch") throw new ApiProblem("idempotency_key_reused");
      // Only possible if a key was ever committed unfinished, which this service never does.
      if (begun.state === "in_progress") throw new ApiProblem("request_in_progress");
      if (begun.state === "completed") {
        return { status: begun.status, body: begun.body, stored: true };
      }
      let answer: Answer;
      try {
        answer = await w.run(tx);
      } catch (error) {
        if (error instanceof ApiProblem) throw error;
        const problem = problemFromDatabase(error, w.enrolling);
        // Keep the original of a 5xx: its SQLSTATE is logged.
        throw problem.status >= 500 ? error : problem;
      }
      await checkAccess(tx);
      await tx.finishKey(key, answer.status, answer.body);
      return answer;
    });
  }

  async function dispatch(
    routeKey: ApiRouteKey,
    request: ApiRequest,
    caller: Caller,
  ): Promise<Answer> {
    switch (routeKey) {
      case "GET /v1/me": {
        parseQuery(QUERIES.none, request.query);
        const scopes = effectiveScopes(caller.snapshot, caller.tokenScopes);
        return read(caller, async (tx) => {
          const me = await tx.me();
          if (!me) throw new ApiProblem("not_found");
          return { status: 200, body: { data: { ...me, scopes } } };
        });
      }
      case "GET /v1/events": {
        const q = parseQuery(QUERIES.events, request.query);
        const filter = { status: q.status ?? null, type: q.type ?? null };
        return list(
          caller,
          q,
          (e: EventSummary) => e.eventId,
          (tx, p) => tx.listEvents({ ...filter, ...p }),
        );
      }
      case "GET /v1/events/{eventId}": {
        parseQuery(QUERIES.none, request.query);
        const eventId = pathId(request, "eventId");
        return read(caller, async (tx) => {
          const event = await tx.getEvent(eventId);
          if (!event) throw new ApiProblem("not_found");
          return { status: 200, body: { data: event }, log: { eventId } };
        });
      }
      case "POST /v1/events/{eventId}/replay": {
        parseQuery(QUERIES.none, request.query);
        const eventId = pathId(request, "eventId");
        const key = idempotencyKey(request);
        const { expectedReplayCount } = parseBody(replayBody, request, { optional: true });
        return write(caller, key, {
          methodPath: `POST /v1/events/${eventId}/replay`,
          input: [expectedReplayCount ?? null],
          scopes:
            expectedReplayCount === undefined
              ? ["events.replay"]
              : ["events.replay", "events.read"],
          async run(tx) {
            await tx.replayEvent(eventId);
            if (expectedReplayCount !== undefined) {
              // The event is locked and was just counted up by one. Any other number means that
              // somebody replayed it after the caller last looked: undo.
              const event = await tx.getEvent(eventId);
              if (event?.replayCount !== expectedReplayCount + 1) {
                throw new ApiProblem("event_changed");
              }
            }
            return {
              status: 202,
              body: { data: { eventId, status: "pending" } },
              log: { eventId },
            };
          },
        });
      }
      case "GET /v1/members": {
        const q = parseQuery(QUERIES.members, request.query);
        const filter = { role: q.role ?? null };
        return list(
          caller,
          q,
          (m: MemberItem) => m.memberId,
          (tx, p) => tx.listMembers({ ...filter, ...p }),
        );
      }
      case "GET /v1/enrollments": {
        const q = parseQuery(QUERIES.enrollments, request.query);
        const filter = { cohortId: q.cohortId ?? null };
        return list(
          caller,
          q,
          (e: EnrollmentItem) => e.enrollmentId,
          (tx, p) => tx.listEnrollments({ ...filter, ...p }),
        );
      }
      case "POST /v1/enrollments": {
        parseQuery(QUERIES.none, request.query);
        const key = idempotencyKey(request);
        const { cohortId, learnerId } = parseBody(enrollBody, request, { optional: false });
        return write(caller, key, {
          methodPath: "POST /v1/enrollments",
          input: [cohortId, learnerId],
          scopes: ["enrollments.write"],
          enrolling: true,
          async run(tx) {
            const result = await tx.enroll(cohortId, learnerId);
            return {
              status: result.outcome === "created" ? 201 : 200,
              body: { data: result },
              log: { enrollmentId: result.enrollmentId, outcome: result.outcome },
            };
          },
        });
      }
      case "GET /v1/certificates": {
        const q = parseQuery(QUERIES.certificates, request.query);
        const filter = { status: q.status ?? null, issuedSince: q.issuedSince ?? null };
        return list(
          caller,
          q,
          (c: CertificateItem) => c.certificateId,
          (tx, p) => tx.listCertificates({ ...filter, ...p }),
        );
      }
      case "GET /v1/certificates/{certificateId}": {
        parseQuery(QUERIES.none, request.query);
        const certificateId = pathId(request, "certificateId");
        return read(caller, async (tx) => {
          const certificate = await tx.getCertificate(certificateId);
          if (!certificate) throw new ApiProblem("not_found");
          return { status: 200, body: { data: certificate }, log: { certificateId } };
        });
      }
    }
  }

  async function answer(request: ApiRequest, ids: Record<string, unknown>): Promise<Answer> {
    if (!isApiRouteKey(request.routeKey)) throw new ApiProblem("not_found");
    const route = API_ROUTES[request.routeKey];
    if (!request.caller) throw new ApiProblem("invalid_token");
    const { clientId, scopes: tokenScopes, expiresAt } = request.caller;
    // Checked here again, on every request: an authorizer result that was kept somewhere must not
    // outlive its token. Written so that a value that is not a number is refused too.
    if (!(expiresAt * 1000 > now())) throw new ApiProblem("invalid_token");

    const snapshot = await deps.store.snapshot(clientId);
    if (snapshot) ids.integrationId = snapshot.integrationId;
    const problem = accessProblem(snapshot, tokenScopes, route.scope ? [route.scope] : []);
    if (problem || !snapshot) throw new ApiProblem(problem ?? "invalid_token");

    const rate = await checkRateLimit(deps.edge, {
      integrationId: snapshot.integrationId,
      kind: route.kind,
      limit: limits[route.kind],
      nowMs: now(),
    });
    if (rate.outcome === "limited") {
      throw new ApiProblem("rate_limited", { retryAfterSeconds: rate.retryAfterSeconds });
    }
    if (rate.outcome === "unavailable") {
      log.error({ ...ids, code: rate.code }, "Edge store unavailable; API write refused");
      throw new ApiProblem("temporarily_unavailable", {
        retryAfterSeconds: rate.retryAfterSeconds,
      });
    }
    if (rate.outcome === "allowed_degraded") {
      log.warn({ ...ids, code: rate.code }, "Edge store unavailable; API read not counted");
    }

    return dispatch(request.routeKey, request, {
      snapshot,
      tokenScopes,
      context: {
        clientId,
        integrationId: snapshot.integrationId,
        organizationId: snapshot.organizationId,
        actingUserId: snapshot.actingUserId,
      },
    });
  }

  return {
    async handle(request) {
      const started = now();
      const ids: Record<string, unknown> = {
        requestId: request.requestId,
        route: isApiRouteKey(request.routeKey) ? request.routeKey : "unknown",
      };
      const key = request.headers.get("idempotency-key");
      if (key) ids.keyHash = sha256(key).slice(0, 16);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-request-id": request.requestId,
      };
      try {
        const a = await answer(request, ids);
        if (a.stored) headers["idempotency-replayed"] = "true";
        log.info(
          {
            ...ids,
            ...a.log,
            status: a.status,
            ...(a.stored ? { storedAnswer: true } : {}),
            durationMs: now() - started,
          },
          "API request",
        );
        return { status: a.status, headers, body: a.body };
      } catch (error) {
        const commitUnknown = error instanceof CommitUnknownError;
        const problem =
          error instanceof ApiProblem
            ? error
            : commitUnknown
              ? new ApiProblem("temporarily_unavailable")
              : problemFromDatabase(error);
        const fields = {
          ...ids,
          status: problem.status,
          code: problem.code,
          durationMs: now() - started,
          ...(commitUnknown ? { commitUnknown: true } : {}),
        };
        if (problem.status >= 500) {
          const info = safeErrorInfo(commitUnknown ? error.cause : error);
          log.error({ ...fields, ...info }, "API request failed");
        } else {
          log.info(fields, "API request refused");
        }
        if (problem.retryAfterSeconds) headers["retry-after"] = String(problem.retryAfterSeconds);
        return {
          status: problem.status,
          headers,
          body: {
            error: {
              code: problem.code,
              message: problem.publicMessage,
              requestId: request.requestId,
              ...(problem.options.fields ? { fields: problem.options.fields } : {}),
            },
          },
        };
      }
    },
  };
}
