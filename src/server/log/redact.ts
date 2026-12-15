/**
 * Log redaction (Stage 6.1). Applied to EVERY log line by the logger, so a mistake at a call
 * site cannot leak credentials.
 *
 * - Values under sensitive KEYS are replaced (tokens, secrets, passwords, cookies, ...).
 * - Sensitive VALUE PATTERNS are replaced anywhere in strings (JWTs, Bearer tokens,
 *   credentials in URLs, OAuth query parameters, session cookies, long secret-like strings).
 * - Email addresses are partly masked (personal data): "priya@example.com" -> "p***@example.com".
 */

export const REDACTED = "[REDACTED]";

/** Keys whose values are always secret (compared without case, "-" and "_"). */
const SECRET_KEY_PARTS = [
  "password",
  "passwd",
  "secret",
  "token",
  "cookie",
  "authorization",
  "apikey",
  "codeverifier",
  "nonce",
  "privatekey",
  "credential",
  "session",
  // Stage 13.2 integrations: webhook signatures and KMS envelope material.
  "signature",
  "ciphertext",
  "datakey",
  "plaintext",
];
const EXACT_SECRET_KEYS = new Set(["state", "code_verifier", "pkcecodeverifier"]);
const EMAIL_KEY = /email/i;

const normalizeKey = (key: string) => key.toLowerCase().replace(/[-_]/g, "");

export function isSecretKey(key: string): boolean {
  const k = normalizeKey(key);
  if (k === "sessionid" || k === "requestid") return false; // identifiers, not secrets
  return (
    EXACT_SECRET_KEYS.has(key.toLowerCase()) || SECRET_KEY_PARTS.some((part) => k.includes(part))
  );
}

export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at < 1) return REDACTED;
  return `${email[0]}***${email.slice(at)}`;
}

const PATTERNS: [RegExp, string | ((match: string, ...groups: string[]) => string)][] = [
  // JWT / JWE (our session cookies and Cognito tokens): base64url segments joined by dots.
  [/\beyJ[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*){1,4}/g, REDACTED],
  // Authorization header values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 " + REDACTED],
  // Credentials inside URLs: scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@/]+@/gi, "$1" + REDACTED + "@"],
  // OAuth / token query parameters.
  [
    /([?&](?:code|state|nonce|token|access_token|refresh_token|id_token|client_secret|code_verifier)=)[^&\s"']+/gi,
    "$1" + REDACTED,
  ],
  // Signed storage links (Stage 12.9): CloudFront and S3 signature parameters...
  [
    /([?&](?:Signature|Policy|Key-Pair-Id|Expires|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=)[^&\s"']+/gi,
    "$1" + REDACTED,
  ],
  // ...and the local driver's download token (the whole link is the capability).
  [/(\/api\/files\/local\/)[^\s?#"'/]+/g, "$1" + REDACTED],
  // Our session / sign-in flow cookies.
  [/\b((?:__Host-)?ct_(?:session|auth_flow)(?:\.\d)?=)[^;\s"']+/g, "$1" + REDACTED],
  // Stage 13.2: webhook signing secrets, whatever their length.
  [/\bwhsec_[A-Za-z0-9_-]{8,}/g, REDACTED],
  // Long secret-looking strings: 41+ hex/base64url characters (our client secret, session
  // secret and DB passwords are 48-64). No "/" so file paths in stack traces survive;
  // longer than the 40-character maximum of an organization URL.
  [/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{41,}(?![A-Za-z0-9_-])/g, REDACTED],
  // Email addresses anywhere in text.
  [/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "$1***$2"],
];

export function scrubString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement as string);
  }
  return out;
}

/** Deep-copies `value` with secrets removed. Handles cycles and limits depth. */
export function scrub(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return scrubString(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return "[Truncated]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1, seen));
  if (value instanceof Date) return value;
  // Errors are left for the logger's error serializer (which scrubs message and stack).
  // Pino runs this field formatter BEFORE serializers, so converting here would hide them.
  if (value instanceof Error) return value;

  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (isSecretKey(key)) out[key] = v === undefined || v === null ? v : REDACTED;
    else if (EMAIL_KEY.test(key) && typeof v === "string") out[key] = maskEmail(v);
    else out[key] = scrub(v, depth + 1, seen);
  }
  return out;
}
