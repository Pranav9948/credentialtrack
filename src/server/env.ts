import "server-only";
import { z } from "zod";
import { logger } from "@/server/log/logger";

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
    // Names the invalid variables; never their values.
    logger.error(
      { problems: z.prettifyError(parsed.error) },
      "Invalid server environment variables",
    );
    throw new Error("Invalid server environment variables. Check .env.local against .env.example.");
  }

  cached = parsed.data;
  return cached;
}

/**
 * Database roles the app must NEVER connect as at runtime: the migration owner and
 * PostgreSQL / AWS RDS administrator accounts.
 */
const FORBIDDEN_RUNTIME_DB_USERS = new Set([
  "credentialtrack_owner",
  "postgres",
  "rdsadmin",
  "rds_superuser",
]);

const databaseUrlSchema = z
  .url({ protocol: /^postgres(ql)?$/, message: "Must be a postgres:// URL" })
  .refine((value) => !FORBIDDEN_RUNTIME_DB_USERS.has(decodeURIComponent(new URL(value).username)), {
    message: "Must use the credentialtrack_app role, never the owner or a superuser",
  });

let cachedDatabaseUrl: string | undefined;

/** Runtime database URL (app role only). Validated on first use; never printed. */
export function getDatabaseUrl(): string {
  if (cachedDatabaseUrl) return cachedDatabaseUrl;

  const parsed = databaseUrlSchema.safeParse(process.env.DATABASE_URL);
  if (!parsed.success) {
    logger.error({ problems: z.prettifyError(parsed.error) }, "Invalid DATABASE_URL");
    throw new Error("Invalid DATABASE_URL. Run `npm run db:init-env` and check .env.local.");
  }

  cachedDatabaseUrl = parsed.data;
  return cachedDatabaseUrl;
}

/** Connections per server process when DATABASE_POOL_MAX is not set. */
export const DEFAULT_DATABASE_POOL_MAX = 10;

const poolMaxSchema = z
  .string()
  .regex(/^\d+$/, { message: "Must be a whole number" })
  .transform(Number)
  .pipe(
    z.number().min(1, { message: "Must be at least 1" }).max(50, { message: "Must be at most 50" }),
  );

let cachedPoolMax: number | undefined;

/**
 * Size of the database connection pool (per server process). Optional: defaults to 10.
 * Size it so that (server processes x DATABASE_POOL_MAX) stays below the database's limit.
 */
export function getDatabasePoolMax(): number {
  if (cachedPoolMax !== undefined) return cachedPoolMax;

  const raw = process.env.DATABASE_POOL_MAX?.trim();
  if (!raw) return (cachedPoolMax = DEFAULT_DATABASE_POOL_MAX);

  const parsed = poolMaxSchema.safeParse(raw);
  if (!parsed.success) {
    logger.error({ problems: z.prettifyError(parsed.error) }, "Invalid DATABASE_POOL_MAX");
    throw new Error("Invalid DATABASE_POOL_MAX: use a whole number from 1 to 50 (default 10).");
  }
  return (cachedPoolMax = parsed.data);
}

/** AWS region of the user pool, taken from the issuer URL (e.g. "ap-southeast-2"). */
export function getCognitoRegion(): string {
  return new URL(getServerEnv().COGNITO_ISSUER_URL).hostname.split(".")[1];
}
