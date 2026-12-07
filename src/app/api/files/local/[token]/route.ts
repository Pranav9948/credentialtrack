import type { NextRequest } from "next/server";
import { logger } from "@/server/log/logger";
import { getFileStorage } from "@/server/storage/config";
import { FILE_RESPONSE_HEADERS, contentDisposition } from "@/server/storage/file-storage";
import { LocalFileStorage } from "@/server/storage/local";

/**
 * GET /api/files/local/{token}   (Stage 9.5, LOCAL storage driver only - 404 otherwise)
 *
 * The local stand-in for a CloudFront signed URL. The token comes from the open route
 * (/org/{slug}/materials/{id}/open) AFTER its authorization check; it is encrypted (no key or
 * path visible), HMAC-signed and valid for 5 minutes. Served with the verified content type,
 * as a download, never sniffed, never cached, sandboxed.
 */
const refuse = (status: number, message: string) =>
  Response.json({ error: { message } }, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const storage = getFileStorage();
  if (!(storage instanceof LocalFileStorage)) return refuse(404, "Not found.");
  const { token } = await params;
  const verified = storage.verifyDownloadToken(token);
  if (!verified.ok) return refuse(403, "This link is invalid or has expired.");
  const { key, contentType, fileName } = verified.claims;
  // Only "files" or "exports" (validated in the signed token; absent = "files").
  const area = verified.claims.area ?? "files";

  let body: Uint8Array;
  try {
    const object = await storage.head(area, key, { tags: false });
    if (!object) return refuse(404, "Not found.");
    body = await storage.readRange(area, key, 0, object.sizeBytes);
  } catch (error) {
    logger.warn({ errorName: (error as Error)?.name ?? "unknown" }, "Local file could not be read");
    // Stage 12.9: a storage error is a temporary problem - never a stack trace, path or message.
    return refuse(503, "This file is temporarily unavailable. Please try again in a few minutes.");
  }
  return new Response(Buffer.from(body), {
    status: 200,
    headers: {
      ...FILE_RESPONSE_HEADERS,
      "Content-Type": contentType,
      "Content-Length": String(body.length),
      // Always a download (decision: no inline rendering of documents).
      "Content-Disposition": contentDisposition(fileName, "attachment"),
    },
  });
}
