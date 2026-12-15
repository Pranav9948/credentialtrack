import type { NextRequest } from "next/server";
import { MAX_BODY_BYTES } from "@/server/integrations/webhooks/ingest";
import { getLocalIngestService } from "@/server/integrations/webhooks/local";

/**
 * POST /api/integrations/local/webhooks/{publicId}   (Stage 13.3, LOCAL development only)
 *
 * The local stand-in for API Gateway + the ingest Lambda: 404 unless the local adapter is on
 * (not production, fake integrations driver, an ingest-role database URL). There is no session:
 * the webhook signature (HMAC with the integration's signing secret) is the only
 * authentication, checked by the ingest service before anything is stored.
 */
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...extra } });

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ publicId: string }> },
) {
  const service = getLocalIngestService();
  if (!service) return json(404, { error: { code: "not_found", message: "Not found." } });

  // Refuse oversized bodies before reading them (the service checks the real size again).
  const length = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    return json(413, {
      error: { code: "payload_too_large", message: "The body is larger than 64 KB." },
    });
  }
  const { publicId } = await params;
  const rawBody = new Uint8Array(await request.arrayBuffer());
  const result = await service.ingest({ publicId, headers: request.headers, rawBody });
  const retry: Record<string, string> =
    "retryAfterSeconds" in result && result.retryAfterSeconds
      ? { "Retry-After": String(result.retryAfterSeconds) }
      : {};
  return json(result.status, result.body, retry);
}
