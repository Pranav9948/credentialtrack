import type { NextRequest } from "next/server";
import { VIDEO_MIME_TYPES } from "@/lib/file-rules";
import { logger } from "@/server/log/logger";
import { getFileStorage } from "@/server/storage/config";
import { FILE_RESPONSE_HEADERS, contentDisposition } from "@/server/storage/file-storage";
import { parseRange } from "@/server/storage/http-range";
import { LocalFileStorage } from "@/server/storage/local";

/**
 * GET /api/files/local/{token}   (Stage 9.5, LOCAL storage driver only - 404 otherwise)
 *
 * The local stand-in for a CloudFront signed URL. The token comes from the open route
 * (/org/{slug}/materials/{id}/open) AFTER its authorization check; it is encrypted (no key or
 * path visible), HMAC-signed and valid for 5 minutes. Served with the verified content type,
 * as a download, never sniffed, never cached, sandboxed.
 *
 * Watch links (MP4 videos only, 2 hours): served "inline" so the page's video player can play
 * them, with partial responses (HTTP Range, 206) so the player can fetch the video in pieces and
 * jump around. Every other file stays a download, whatever the token says.
 */
const refuse = (status: number, message: string) =>
  Response.json({ error: { message } }, { status, headers: { "Cache-Control": "no-store" } });

export async function GET(
  request: NextRequest,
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
  // Inline only for a watch link to a video; documents are always downloads.
  const watch = verified.claims.disposition === "inline" && VIDEO_MIME_TYPES.includes(contentType);

  let body: Uint8Array;
  let range: { start: number; end: number } | null = null;
  let size: number;
  try {
    const object = await storage.head(area, key, { tags: false });
    if (!object) return refuse(404, "Not found.");
    size = object.sizeBytes;
    if (watch) {
      const parsed = parseRange(request.headers.get("range"), size);
      if (parsed === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          headers: { ...FILE_RESPONSE_HEADERS, "Content-Range": `bytes */${size}` },
        });
      }
      range = parsed;
    }
    body = await storage.readRange(area, key, range?.start ?? 0, range?.end ?? size);
  } catch (error) {
    logger.warn({ errorName: (error as Error)?.name ?? "unknown" }, "Local file could not be read");
    // Stage 12.9: a storage error is a temporary problem - never a stack trace, path or message.
    return refuse(503, "This file is temporarily unavailable. Please try again in a few minutes.");
  }
  const headers: Record<string, string> = {
    ...FILE_RESPONSE_HEADERS,
    "Content-Type": contentType,
    "Content-Length": String(body.length),
    "Content-Disposition": contentDisposition(fileName, watch ? "inline" : "attachment"),
  };
  if (watch) headers["Accept-Ranges"] = "bytes";
  if (range) {
    headers["Content-Range"] = `bytes ${range.start}-${range.start + body.length - 1}/${size}`;
  }
  return new Response(Buffer.from(body), { status: range ? 206 : 200, headers });
}
