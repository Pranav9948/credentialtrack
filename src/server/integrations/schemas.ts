import "server-only";
import { z } from "zod";
import { INTEGRATION_EVENT_TYPES, INTEGRATION_SCOPES } from "@/server/db/schema";

/**
 * Input validation for the integrations admin (Stage 13.2). The database functions check the
 * same rules again (drizzle/0048 app.integration_check_config); validating here first gives
 * clear field messages and keeps value-carrying database messages out of the UI.
 */
export const uuidSchema = z.uuid({ message: "Not found." });

const unique = <T>(values: T[]) => [...new Set(values)];

export const integrationInputSchema = z
  .object({
    name: z
      .string({ message: "Please enter a name." })
      .trim()
      .min(1, { message: "Please enter a name." })
      .max(100, { message: "The name must be 100 characters or fewer." })
      .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), {
        message: "The name must be a single line of text.",
      }),
    scopes: z
      .array(z.enum(INTEGRATION_SCOPES, { message: "Choose a supported scope." }))
      .transform(unique),
    eventTypes: z
      .array(z.enum(INTEGRATION_EVENT_TYPES, { message: "Choose a supported event type." }))
      .transform(unique),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.scopes.length === 0 && value.eventTypes.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["scopes"],
        message: "Choose at least one API scope or one webhook event type.",
      });
    }
    if (
      value.eventTypes.includes("enrollment.requested") &&
      !value.scopes.includes("enrollments.write")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["eventTypes"],
        message: "The enrollment.requested event needs the enrollments.write scope.",
      });
    }
  });

export type IntegrationInput = z.infer<typeof integrationInputSchema>;

/** Cognito app client id (also checked by the database). */
export const clientIdSchema = z.string().regex(/^[A-Za-z0-9_+]{1,128}$/, { message: "Not found." });
/** Cognito client secret id (opaque; bounded). */
export const clientSecretIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_+=:.-]{1,128}$/, { message: "Not found." });

/** PostgreSQL text[] literal of already-validated catalogue values (no quoting needed). */
export function textArrayLiteral(values: readonly string[]): string {
  for (const v of values) {
    if (!/^[a-z]+\.[a-z]+$/.test(v) && !/^[a-z]+$/.test(v)) throw new TypeError("unsafe value");
  }
  return `{${values.join(",")}}`;
}
