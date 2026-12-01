import type { NextRequest } from "next/server";
import { MAX_FILE_BYTES } from "@/lib/file-rules";
import { getFileStorage } from "@/server/storage/config";
import { LocalFileStorage } from "@/server/storage/local";

/**
 * POST /api/files/local-upload   (Stage 9.4, LOCAL storage driver only - 404 otherwise)
 *
 * The local stand-in for an S3 upload form: multipart/form-data with the "token" field from
 * POST .../materials/{id}/upload, then the file as "file". The token (encrypted, HMAC-signed,
 * 10 minutes) is the only authorization and fixes the storage location, type and EXACT size;
 * the browser can choose none of them. Saved into "incoming"; nothing is trusted until
 * POST .../finalize checks the file.
 */
const FORM_OVERHEAD = 64 * 1024;

const reply = (status: number, message?: string) =>
  message
    ? Response.json({ error: { message } }, { status, headers: { "Cache-Control": "no-store" } })
    : new Response(null, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: NextRequest) {
  const storage = getFileStorage();
  if (!(storage instanceof LocalFileStorage)) return reply(404, "Not found.");

  const length = Number(request.headers.get("content-length") ?? "NaN");
  if (!Number.isFinite(length)) return reply(411, "Content-Length is required.");
  if (length > MAX_FILE_BYTES + FORM_OVERHEAD) return reply(413, "The file is too large.");

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply(400, "Send the upload as multipart/form-data.");
  }
  const token = form.get("token");
  const file = form.get("file");
  if (typeof token !== "string" || !(file instanceof Blob)) {
    return reply(400, "The upload form is incomplete.");
  }
  const verified = storage.verifyUploadToken(token);
  if (!verified.ok) return reply(403, "This upload link is invalid or has expired.");
  const { key, contentType, sizeBytes } = verified.claims;
  if (file.size !== sizeBytes) return reply(400, "The file size does not match.");
  // The material's upload is already decided (processing, available, rejected, abandoned): a
  // replayed token must not leave a new file behind.
  const CLOSED = "This upload is already finished.";
  if ((await storage.uploadsClosed(key)) || (await storage.head("files", key))) {
    return reply(409, CLOSED);
  }

  // Repeated uploads with a valid token overwrite the same single object (never a second file).
  await storage.put("incoming", key, new Uint8Array(await file.arrayBuffer()), { contentType });
  // Closed while we were writing? Then remove what we just wrote.
  if (await storage.uploadsClosed(key)) {
    await storage.delete("incoming", key);
    return reply(409, CLOSED);
  }
  return reply(204);
}
