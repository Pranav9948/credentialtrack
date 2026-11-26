import { connection, NextResponse } from "next/server";

/**
 * GET /api/health
 *
 * Simple liveness check used by Docker, CI smoke tests and (later) hosting/monitoring.
 * Returns 200 with { status: "ok" } while the server is running.
 */
export async function GET() {
  // Opt out of build-time prerendering so every request gets a live response.
  await connection();

  return NextResponse.json({
    status: "okayy",
    timestamp: new Date().toISOString(),
  });
}
