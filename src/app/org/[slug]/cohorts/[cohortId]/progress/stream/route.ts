import type { NextRequest } from "next/server";
import { nowSeconds } from "@/server/auth/crypto";
import { isExpired, readSession } from "@/server/auth/session";
import { evaluateOrgAccess } from "@/server/authz/org-access";
import { NotFoundError } from "@/server/errors";
import { logger } from "@/server/log/logger";
import { createCohortStream, type RecheckResult } from "@/server/realtime/cohort-stream";
import { acquireStreamSlot, getStreamEnvironment } from "@/server/realtime/stream-deps";
import { getCohort } from "@/server/training/cohorts";
import { idParam } from "@/server/training/common";

/**
 * GET /org/{slug}/cohorts/{cohortId}/progress/stream  (Stage 8.9, Option B)
 *
 * Server-sent events with live, ANONYMOUS progress snapshots of ONE cohort, for staff
 * (enrollments:view). The browser never talks to Convex and never sees a token: this server
 * subscribes on its behalf. Before anything is streamed: session, permission, cohort in this
 * organization. Every 60 s again - plus a live Cognito check of the access token (fail closed).
 *
 * Node.js runtime: the Convex client, its WebSocket and crypto need Node. Route handlers run on
 * Node.js by default in Next.js 16; with cacheComponents enabled a `runtime` segment config is
 * rejected by the build (so Edge cannot be selected here either) - hence no export.
 */

const json = (status: number, message: string) =>
  Response.json({ error: { message } }, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string; cohortId: string }> },
) {
  const { slug, cohortId } = await params;

  // 1. The normal session cookie, then the same permission as the staff progress page.
  const session = await readSession(request.cookies);
  const access = await evaluateOrgAccess(session, slug, "enrollments:view");
  switch (access.status) {
    case "ok":
      break;
    case "unauthenticated":
    case "stale-session":
      return json(401, "Please sign in.");
    case "not-found":
      return json(404, "Not found.");
    case "suspended":
    case "forbidden":
      return json(403, "You do not have permission to view this progress.");
  }
  if (!session) return json(401, "Please sign in."); // (narrowing; checked above)

  // 2. The cohort must exist in THIS organization (RLS + organization filter).
  if (!idParam.safeParse(cohortId).success) return json(404, "Not found.");
  try {
    await getCohort(access, cohortId);
  } catch (error) {
    if (error instanceof NotFoundError) return json(404, "Not found.");
    throw error;
  }

  // 3. Live progress configured? Then reserve a stream slot (3 per user, 100 per process).
  const env = getStreamEnvironment();
  if (!env) return json(503, "Live updates are not available.");
  const release = acquireStreamSlot(access.user.id, env.limits);
  if (!release) return json(429, "Too many live views are open. Close one and try again.");

  const orgId = access.org.id;
  const userId = access.user.id;

  /** Every 60 s: local expiry, Cognito (fail closed), membership/permission, cohort. */
  const recheck = async (): Promise<RecheckResult> => {
    if (isExpired(session) || session.accessTokenExpiresAt <= nowSeconds())
      return "session-expired";
    const cognito = await env.verifyAccessToken(session.accessToken);
    if (cognito === "revoked") return "session-revoked";
    if (cognito !== "valid") return "revalidation-unavailable";
    try {
      const again = await evaluateOrgAccess(session, slug, "enrollments:view");
      if (again.status === "unauthenticated" || again.status === "stale-session") {
        return "session-expired";
      }
      if (again.status !== "ok" || again.org.id !== orgId || again.user.id !== userId) {
        return "access-revoked";
      }
      await getCohort(again, cohortId);
      return "ok";
    } catch (error) {
      return error instanceof NotFoundError ? "access-revoked" : "revalidation-unavailable";
    }
  };

  const stream = createCohortStream(
    { orgId, cohortId, signal: request.signal },
    {
      source: env.source,
      tokens: env.tokens,
      recheck,
      timings: env.timings,
      onClosed: () => {
        release();
        logger.debug({ orgId, cohortId }, "Progress stream closed");
      },
    },
  );

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
