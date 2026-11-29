import { NextResponse, type NextRequest } from "next/server";
import { checkDatabaseReadiness, type ProbeResult } from "@/server/db/health";
import { REQUEST_ID_HEADER, loggerFor, requestIdFrom } from "@/server/log/request";

/**
 * GET /api/health/ready   (readiness: "may this instance receive traffic?")
 *
 * 200 { status: "ready", checks: { database: "ok" } }
 * 503 { status: "unavailable", checks: { database: "unavailable" } }
 *
 * Public (load balancers and container platforms cannot sign in), so the body never contains
 * hosts, users, error messages or timings - those go to the server log only.
 * Liveness ("is the process running?") stays at GET /api/health and never touches the database.
 */
export async function GET(request: NextRequest) {
  // Reading the request makes this run per request (never prerendered or cached).
  const requestId = requestIdFrom(request.headers);
  const log = loggerFor(requestId, { route: "/api/health/ready" });

  let result: ProbeResult;
  try {
    result = await checkDatabaseReadiness();
  } catch (err) {
    // E.g. invalid DATABASE_URL: still a plain 503, details only in the log.
    log.error({ err }, "Readiness check could not run");
    result = { ok: false, durationMs: 0, reason: "error" };
  }

  if (!result.ok) {
    log.warn(
      { reason: result.reason, code: result.code, durationMs: result.durationMs },
      "Readiness check failed: database unavailable",
    );
  }

  const database = result.ok ? "ok" : "unavailable";
  return NextResponse.json(
    { status: result.ok ? "ready" : "unavailable", checks: { database } },
    {
      status: result.ok ? 200 : 503,
      headers: { "Cache-Control": "no-store", [REQUEST_ID_HEADER]: requestId },
    },
  );
}
