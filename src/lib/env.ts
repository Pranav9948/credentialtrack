import { z } from "zod";

/**
 * Single source of truth for environment variables.
 *
 * - Every variable the app uses is declared and validated here.
 * - Import `env` from "@/lib/env" instead of reading `process.env` directly.
 * - If a variable is missing or invalid, the app fails fast with a clear message.
 *
 * Note: NEXT_PUBLIC_* values must be read as `process.env.NEXT_PUBLIC_X` literally
 * (as below) so Next.js can include them in browser code.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  NEXT_PUBLIC_APP_NAME: z.string().min(1),
  NEXT_PUBLIC_APP_URL: z.url(),
});

const parsed = envSchema.safeParse({
  NODE_ENV: process.env.NODE_ENV,
  NEXT_PUBLIC_APP_NAME: process.env.NEXT_PUBLIC_APP_NAME,
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
});

if (!parsed.success) {
  console.error("❌ Invalid environment variables:\n" + z.prettifyError(parsed.error));
  throw new Error(
    "Invalid environment variables. Check your .env.local file against .env.example.",
  );
}

export const env = parsed.data;
