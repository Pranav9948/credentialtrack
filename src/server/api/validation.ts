import "server-only";
import type { z } from "zod";
import { ValidationError } from "@/server/errors";

/**
 * Zod validation for API input (Step 6.2).
 *
 * Failures become a `ValidationError` (400 VALIDATION_FAILED) with per-field messages.
 * The values the caller sent are never copied into the response: only the field path and
 * the schema's message. Paths that do not look like ordinary field names (e.g. keys chosen
 * by the caller) are reported under "_" instead.
 */
const SAFE_PATH = /^[A-Za-z0-9_.-]{1,64}$/;

export function fieldErrorsFrom(error: z.ZodError): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) {
    let key = issue.path.map(String).join(".");
    let message = issue.message;
    if (issue.code === "unrecognized_keys") {
      // Zod's message lists the unknown key names, which the caller chose: do not echo them.
      message = "Unknown fields are not allowed.";
    }
    if (!SAFE_PATH.test(key)) key = "_";
    fieldErrors[key] ??= message;
  }
  return fieldErrors;
}

/** Validates `input` against `schema`, or throws a ValidationError. */
export function validate<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new ValidationError("Please check the highlighted fields.", {
    fieldErrors: fieldErrorsFrom(result.error),
  });
}

/** Query string -> plain object. A key given more than once becomes an array (schemas reject it). */
export function queryObject(params: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    out[key] = values.length === 1 ? values[0] : values;
  }
  return out;
}

/** Largest JSON body accepted by API routes. */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Reads a JSON request body: must be `application/json`, at most MAX_BODY_BYTES (checked while
 * reading, so a huge body is never fully loaded), and valid JSON.
 */
export async function readJsonBody(request: Request): Promise<unknown> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    throw new ValidationError("The request body must be JSON (Content-Type: application/json).");
  }
  const tooLarge = () => new ValidationError("The request body is too large.");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw tooLarge();

  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") throw new ValidationError("The request body is empty.");
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("The request body is not valid JSON.");
  }
}
