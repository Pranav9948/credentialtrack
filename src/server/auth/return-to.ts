/**
 * Open-redirect protection.
 *
 * Only same-site paths such as "/dashboard" or "/profile?tab=1" are allowed as the place to
 * send a user after sign-in. Anything else ("https://evil.com", "//evil.com", "/\\evil.com",
 * "javascript:...") falls back to the default.
 */
export const DEFAULT_RETURN_TO = "/dashboard";

const BASE = "http://return-to.invalid";

export function safeReturnTo(value: unknown, fallback: string = DEFAULT_RETURN_TO): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return fallback;

  // Must be a path on this site: starts with exactly one "/" and has no backslashes
  // or control characters (browsers treat "/\" like "//").
  if (!value.startsWith("/") || value.startsWith("//")) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback;

  let url: URL;
  try {
    url = new URL(value, BASE);
  } catch {
    return fallback;
  }
  if (url.origin !== BASE) return fallback;

  // Never send people back into the auth routes (avoids redirect loops).
  if (url.pathname === "/auth" || url.pathname.startsWith("/auth/")) return fallback;

  return url.pathname + url.search + url.hash;
}
