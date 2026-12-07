import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import type { Logger } from "pino";
import type { z } from "zod";
import { env } from "@/lib/env";
import { clearSession, writeSession, type Session } from "@/server/auth/session";
import { evaluateOrgAccess, type OrgAccessResult } from "@/server/authz/org-access";
import type { MemberRole, Permission } from "@/server/authz/permissions";
import {
  ForbiddenError,
  NotFoundError,
  UnauthenticatedError,
  ValidationError,
  toAppError,
  toErrorResponse,
} from "@/server/errors";
import { REQUEST_ID_HEADER, loggerFor, requestIdFrom } from "@/server/log/request";
import { resolveApiSession } from "./session";
import { queryObject, readJsonBody, validate } from "./validation";

/**
 * The shared wrapper for every /api/v1 route handler (Step 6.2).
 *
 *   export const GET = apiRoute(
 *     { route: "/api/v1/me", query: meQuerySchema, org: { slug: ({ query }) => query.org, permission: "org:view" } },
 *     async ({ user, org }) => getMe(user.id, org),
 *   );
 *
 * In order, for every request:
 *  1. Request ID   - reuse a safe incoming `x-request-id` or create one; on every response.
 *  2. Same origin  - POST/PUT/PATCH/DELETE from another site -> 403 (CSRF protection).
 *  3. Session      - read + silently renew the Cognito session (JSON 401, never a redirect).
 *  4. Validation   - Zod schemas for params, query and JSON body -> 400 with fieldErrors.
 *  5. Organization - the existing Stage 5 check (evaluateOrgAccess): membership, suspension,
 *                    permission. Platform Admins get no exception here.
 *  6. Handler      - business logic in src/server services, which open their own
 *                    withDbContext() transaction (RLS) with the checked user/org ids.
 *  7. Response     - `{ data }` on success, `{ error: { code, message, requestId } }` on
 *                    failure (Stage 6.1 toErrorResponse), `Cache-Control: no-store`, and the
 *                    renewed/cleared session cookie on EVERY path.
 *  8. Logging      - one line per request (method, route, status, duration, user/org ids).
 *                    Never session contents, tokens, cookies, bodies or query values.
 */

export interface ApiUser {
  /** users.id (database id). The Cognito `sub` and tokens are never given to handlers. */
  id: string;
}

export interface ApiOrg {
  id: string;
  slug: string;
  name: string;
  role: MemberRole;
}

type Schema = z.ZodType | undefined;
type Output<S extends Schema> = S extends z.ZodType ? z.output<S> : undefined;

export interface ApiRouteOptions<
  A extends "user" | "none",
  Q extends Schema,
  B extends Schema,
  P extends Schema,
  R extends boolean,
> {
  /** Route label used in logs, e.g. "/api/v1/me" (no ids or query values). */
  route: string;
  /** "user" (default): a signed-in user is required. "none": public endpoint. */
  auth?: A;
  query?: Q;
  body?: B;
  params?: P;
  /** Organization context, checked with the Stage 5 rules before the handler runs. */
  org?: {
    /** Where the organization slug comes from (validated params or query). */
    slug: (input: { query: Output<Q>; params: Output<P> }) => string | undefined;
    /** Permission the caller's role must have in that organization. */
    permission: Permission;
    /** true: the slug must be given. false (default): the handler gets org = null without one. */
    required?: R;
  };
  /**
   * Stage 12.4 (optional): turn ANY failure of this route - including the session and
   * organization checks - into a safe AppError before the response is built (e.g. "database
   * unavailable" -> 503 for the report API). Without it, toAppError decides (unchanged).
   */
  mapError?: (error: unknown) => unknown;
}

export interface ApiContext<
  A extends "user" | "none",
  Q extends Schema,
  B extends Schema,
  P extends Schema,
  R extends boolean,
> {
  request: NextRequest;
  requestId: string;
  /** Logger bound to this request (requestId, route, method). */
  log: Logger;
  user: A extends "none" ? null : ApiUser;
  org: R extends true ? ApiOrg : ApiOrg | null;
  query: Output<Q>;
  body: Output<B>;
  params: Output<P>;
}

/** Return `withStatus(201, data)` from a handler to use a status other than 200. */
export class ApiResult<T> {
  constructor(
    readonly status: number,
    readonly data: T,
    /** Optional extra information next to `data` (e.g. paging), sent as `meta`. */
    readonly meta?: Record<string, unknown>,
  ) {}
}

export function withStatus<T>(status: number, data: T): ApiResult<T> {
  return new ApiResult(status, data);
}

/**
 * Stage 10.8: 200 with `{ data, meta }` - for lists that page (meta = paging details). `data`
 * keeps the same shape as before, so existing clients are unaffected.
 */
export function withMeta<T>(data: T, meta: Record<string, unknown>): ApiResult<T> {
  return new ApiResult(200, data, meta);
}

/** Next.js route handler signature (params is a Promise in Next.js 15+). */
export type RouteHandler = (
  request: NextRequest,
  context: { params: Promise<unknown> },
) => Promise<Response>;

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Browsers send Origin / Sec-Fetch-Site on cross-site requests; refuse them for changes. */
function checkSameOrigin(request: NextRequest): void {
  if (!UNSAFE_METHODS.has(request.method)) return;
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (
    (origin && origin !== new URL(env.NEXT_PUBLIC_APP_URL).origin) ||
    site === "cross-site" ||
    site === "same-site"
  ) {
    throw new ForbiddenError("Cross-site requests are not allowed.");
  }
}

/** Stage 5 access decision -> organization context, or the matching API error. */
export function orgFromAccess(result: OrgAccessResult): ApiOrg {
  switch (result.status) {
    case "ok":
      return { id: result.org.id, slug: result.org.slug, name: result.org.name, role: result.role };
    case "unauthenticated":
    case "stale-session":
      throw new UnauthenticatedError();
    case "not-found":
      // Unknown organization and "not a member" look exactly the same (no existence leak).
      throw new NotFoundError("Organization not found.");
    case "suspended":
      throw new ForbiddenError("This organization is suspended.");
    case "forbidden":
      throw new ForbiddenError();
  }
}

export function apiRoute<
  A extends "user" | "none" = "user",
  Q extends Schema = undefined,
  B extends Schema = undefined,
  P extends Schema = undefined,
  R extends boolean = false,
>(
  options: ApiRouteOptions<A, Q, B, P, R>,
  handler: (context: ApiContext<A, Q, B, P, R>) => Promise<unknown>,
): RouteHandler {
  const auth = options.auth ?? "user";
  if (options.org && auth === "none") {
    throw new Error(`${options.route}: organization context requires auth: "user"`);
  }

  return async function handle(request, context) {
    // Reading request headers/cookies (below) makes Next.js run this per request: API routes
    // are never prerendered or cached at build time (checked in the production build output).
    const started = performance.now();
    const requestId = requestIdFrom(request.headers);
    const log = loggerFor(requestId, { route: options.route, method: request.method });

    // What to do with the session cookie - applied to success AND error responses.
    let renewed: Session | null = null;
    let clearCookie = false;
    let userId: string | undefined;
    let orgId: string | undefined;

    let status: number;
    let payload: unknown;
    let failure: unknown;
    try {
      checkSameOrigin(request);

      let user: ApiUser | null = null;
      let session: Session | null = null;
      if (auth === "user") {
        const result = await resolveApiSession(request, log);
        renewed = result.renewed;
        if (result.status === "signed-out") {
          clearCookie = result.clearCookie;
          throw new UnauthenticatedError();
        }
        if (result.status === "stale-session") {
          throw new UnauthenticatedError("Please sign in again.");
        }
        session = result.session;
        user = { id: result.session.user.dbUserId };
        userId = user.id;
      }

      const params = (
        options.params ? validate(options.params, await context.params) : undefined
      ) as Output<P>;
      const query = (
        options.query
          ? validate(options.query, queryObject(request.nextUrl.searchParams))
          : undefined
      ) as Output<Q>;
      const body = (
        options.body ? validate(options.body, await readJsonBody(request)) : undefined
      ) as Output<B>;

      let org: ApiOrg | null = null;
      if (options.org) {
        const slug = options.org.slug({ query, params });
        if (slug !== undefined) {
          org = orgFromAccess(await evaluateOrgAccess(session, slug, options.org.permission));
          orgId = org.id;
        } else if (options.org.required) {
          throw new ValidationError("Please check the highlighted fields.", {
            fieldErrors: { org: "An organization is required." },
          });
        }
      }

      const result = await handler({
        request,
        requestId,
        log,
        user: user as ApiContext<A, Q, B, P, R>["user"],
        org: org as ApiContext<A, Q, B, P, R>["org"],
        query,
        body,
        params,
      });
      status = result instanceof ApiResult ? result.status : 200;
      payload = {
        data: (result instanceof ApiResult ? result.data : result) ?? null,
        ...(result instanceof ApiResult && result.meta ? { meta: result.meta } : {}),
      };
    } catch (error) {
      failure = error;
      const response = toErrorResponse(
        options.mapError ? options.mapError(error) : error,
        requestId,
      );
      status = response.status;
      payload = response.body;
    }

    const response = NextResponse.json(payload, { status });
    response.headers.set(REQUEST_ID_HEADER, requestId);
    response.headers.set("Cache-Control", "no-store");
    if (clearCookie) clearSession(response.cookies, request.cookies);
    else if (renewed) await writeSession(response.cookies, request.cookies, renewed);

    const line = {
      status,
      durationMs: Math.round(performance.now() - started),
      ...(userId ? { userId } : {}),
      ...(orgId ? { orgId } : {}),
    };
    if (failure === undefined) {
      log.info(line, "API request");
    } else if (status >= 500) {
      log.error({ ...line, err: failure }, "API request failed");
    } else {
      log.info(
        {
          ...line,
          errorCode: toAppError(options.mapError ? options.mapError(failure) : failure).code,
        },
        "API request",
      );
    }
    return response;
  };
}
