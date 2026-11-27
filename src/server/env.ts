import "server-only";
import { z } from "zod";

/**
 * Server-only environment variables (secrets and backend configuration).
 *
 * - Never import this file from client components; `server-only` makes the build fail if you do.
 * - None of these use the NEXT_PUBLIC_ prefix, so Next.js never sends them to the browser.
 * - Validated lazily (on first use) so pages that do not need auth still work without them.
 */
const serverEnvSchema = z.object({
  COGNITO_ISSUER_URL: z
    .url()
    .refine((value) => /^https:\/\/cognito-idp\.[a-z0-9-]+\.amazonaws\.com\/.+/.test(value), {
      message: "Must look like https://cognito-idp.<region>.amazonaws.com/<userPoolId>",
    }),
  COGNITO_DOMAIN_URL: z
    .url()
    .refine((value) => value.startsWith("https://"), { message: "Must use https://" })
    .transform((value) => value.replace(/\/+$/, "")),
  COGNITO_CLIENT_ID: z.string().min(1),
  COGNITO_CLIENT_SECRET: z.string().min(1),
  SESSION_SECRET: z.string().min(32, { message: "Must be at least 32 characters" }),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

let cached: ServerEnv | undefined;

export function getServerEnv(): ServerEnv {
  if (cached) return cached;

  const parsed = serverEnvSchema.safeParse({
    COGNITO_ISSUER_URL: process.env.COGNITO_ISSUER_URL,
    COGNITO_DOMAIN_URL: process.env.COGNITO_DOMAIN_URL,
    COGNITO_CLIENT_ID: process.env.COGNITO_CLIENT_ID,
    COGNITO_CLIENT_SECRET: process.env.COGNITO_CLIENT_SECRET,
    SESSION_SECRET: process.env.SESSION_SECRET,
  });

  if (!parsed.success) {
    // Prints which variable is wrong, never the values themselves.
    console.error("❌ Invalid server environment variables:\n" + z.prettifyError(parsed.error));
    throw new Error("Invalid server environment variables. Check .env.local against .env.example.");
  }

  cached = parsed.data;
  return cached;
}

/** AWS region of the user pool, taken from the issuer URL (e.g. "ap-southeast-2"). */
export function getCognitoRegion(): string {
  return new URL(getServerEnv().COGNITO_ISSUER_URL).hostname.split(".")[1];
}
