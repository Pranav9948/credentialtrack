import "server-only";
import { z } from "zod";
import { INTEGRATION_EVENT_TYPES, type IntegrationEventType } from "@/server/db/schema";
import {
  matchSignature,
  readSignedHeaders,
  type HeaderProblem,
  type HeaderReader,
} from "./signature";

/**
 * Registries (design Section 7.3): `integrations.provider` selects a VERIFIER, and
 * (provider, event type) selects a strict SCHEMA. A new provider = one verifier + its schemas
 * (+ handlers in 13.5); the ingest service does not change.
 */

// ------------------------------------------------------------------------- verifiers

export interface VerifyInput<K> {
  headers: HeaderReader;
  rawBody: Uint8Array;
  nowSeconds: number;
  /** The integration's usable secrets, already decrypted. */
  secrets: readonly { key: K; secret: Buffer }[];
}

export type VerifyResult<K> =
  | { ok: true; key: K; deliveryId: string; timestamp: number }
  | { ok: false; problem: HeaderProblem | "no_match" };

export interface WebhookVerifier {
  /** Header checks only (before any secret is loaded or decrypted). */
  precheck(
    headers: HeaderReader,
    nowSeconds: number,
  ): { ok: true; deliveryId: string } | { ok: false; problem: HeaderProblem };
  verify<K>(input: VerifyInput<K>): VerifyResult<K>;
}

const genericHmacV1: WebhookVerifier = {
  precheck(headers, nowSeconds) {
    const parsed = readSignedHeaders(headers, nowSeconds);
    return parsed.ok ? { ok: true, deliveryId: parsed.value.deliveryId } : parsed;
  },
  verify({ headers, rawBody, nowSeconds, secrets }) {
    const parsed = readSignedHeaders(headers, nowSeconds);
    if (!parsed.ok) return parsed;
    const key = matchSignature(secrets, parsed.value, rawBody);
    if (key === null) return { ok: false, problem: "no_match" };
    return {
      ok: true,
      key,
      deliveryId: parsed.value.deliveryId,
      timestamp: parsed.value.timestamp,
    };
  },
};

export const WEBHOOK_PROVIDERS = ["generic_hmac_v1"] as const;
export type WebhookProvider = (typeof WEBHOOK_PROVIDERS)[number];

const VERIFIERS: Record<WebhookProvider, WebhookVerifier> = {
  generic_hmac_v1: genericHmacV1,
};

export function verifierFor(provider: WebhookProvider): WebhookVerifier {
  return VERIFIERS[provider];
}

// ---------------------------------------------------------------------------- schemas

/**
 * Strict event schemas (design Section 8). Unknown fields anywhere are refused, so personal data
 * (names, emails, patient or clinical data, ...) cannot be submitted. The organization is never
 * accepted from the body: it always comes from the integration.
 */
const envelope = <T extends IntegrationEventType, D extends z.ZodType<Record<string, unknown>>>(
  type: T,
  data: D,
) => z.strictObject({ type: z.literal(type), data });

/**
 * A UUID in PostgreSQL's own lower-case form. Senders may use capitals (the same id); the
 * event handlers (0054) accept only the lower-case form.
 */
const id = () => z.uuid().toLowerCase();

const ping = envelope("ping", z.strictObject({}));

const enrollmentRequested = envelope(
  "enrollment.requested",
  z.strictObject({
    cohortId: id(),
    learnerId: id(),
    /** The sender's correlation id; must not contain personal data (integrator guide). */
    externalReference: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,64}$/)
      .optional(),
  }),
);

type EnvelopeSchema = z.ZodType<{ type: IntegrationEventType; data: Record<string, unknown> }>;

const SCHEMAS: Record<WebhookProvider, Record<IntegrationEventType, EnvelopeSchema>> = {
  generic_hmac_v1: {
    ping,
    "enrollment.requested": enrollmentRequested,
  },
};

export type EventParse =
  | {
      ok: true;
      eventType: IntegrationEventType;
      /**
       * What is stored in `inbound_events.payload` and read by the handlers (0054): the complete
       * validated `data` object, WITHOUT the envelope. The type has its own column.
       */
      payload: Record<string, unknown>;
    }
  | { ok: false; problem: "unknown_type" | "not_allowed" | "invalid"; fields: string[] };

const MAX_FIELDS = 20;

/** Field paths only (never values), for the 422 answer and the logs. */
function fieldPaths(error: z.ZodError): string[] {
  const paths = error.issues.map((i) => (i.path.length ? i.path.join(".") : "(root)"));
  return [...new Set(paths)].slice(0, MAX_FIELDS);
}

/** Envelope + strict schema of the event type, and the integration's allow-list. */
export function parseEvent(
  provider: WebhookProvider,
  body: unknown,
  allowedEventTypes: readonly string[],
): EventParse {
  const head = z.object({ type: z.string() }).safeParse(body);
  if (!head.success) return { ok: false, problem: "invalid", fields: fieldPaths(head.error) };
  const type = head.data.type;
  if (!(INTEGRATION_EVENT_TYPES as readonly string[]).includes(type)) {
    return { ok: false, problem: "unknown_type", fields: ["type"] };
  }
  const eventType = type as IntegrationEventType;
  if (!allowedEventTypes.includes(eventType)) {
    return { ok: false, problem: "not_allowed", fields: ["type"] };
  }
  const parsed = SCHEMAS[provider][eventType].safeParse(body);
  if (!parsed.success) return { ok: false, problem: "invalid", fields: fieldPaths(parsed.error) };
  return { ok: true, eventType, payload: parsed.data.data };
}
