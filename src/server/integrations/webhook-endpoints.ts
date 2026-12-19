import "server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { withDbContext } from "@/server/db/context";
import {
  OUTGOING_EVENT_TYPES,
  outgoingEvents,
  webhookDeliveries,
  webhookEndpoints,
  type MemberRole,
  type OutgoingEventType,
} from "@/server/db/schema";
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  RateLimitedError,
  RuleViolationError,
  UnavailableError,
  ValidationError,
  ConflictError,
  databaseError,
  fromDatabaseError,
  toAppError,
} from "@/server/errors";
import { logger } from "@/server/log/logger";
import { AddressRefusedError, checkWebhookAddress } from "./address-check";
import { secretIssueLimiter } from "./admin";
import { getIntegrationServices } from "./config";
import { generateSigningSecret, sealOutgoingSigningSecret, type SealedSecret } from "./envelope";
import { KmsError } from "./kms";
import { uuidSchema } from "./schemas";

/**
 * Outgoing webhook endpoints (Stage 15.8, decision E7, design Sections 4.3 and 5).
 *
 * The database (migration 0060) is the source of truth and checks everything again:
 * app.webhook_endpoint_* functions (owner/admin of the CURRENT organization, limits, event scopes,
 * rotation, ping limit), app.webhook_delivery_replay, row security on every read.
 *
 * This module adds:
 * - an owner/admin check before any database call (defence in depth; the Server Actions check
 *   integrations:manage first);
 * - the address check (address-check.ts) on create AND on every update;
 * - the signing secret: generated here (32 random bytes), sealed with KMS (context: organization,
 *   endpoint, secret), stored sealed, returned ONCE to the caller. It is never logged, audited,
 *   listed or returned again. The web app cannot decrypt it (no KMS Decrypt);
 * - that every endpoint, secret and delivery belongs to the integration and endpoint named in
 *   the page address (another organization's or integration's ids are "not found").
 *
 * Nothing returned here holds a delivery payload, a signature or a secret. Logs carry ids and
 * codes only, never addresses (they can carry customer tokens).
 */

type Caller = { user: { id: string }; org: { id: string }; role: MemberRole };
type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

const KMS_TIMEOUT_MS = 10_000;
const log = logger.child({ component: "webhook-endpoints" });

export const MAX_ENDPOINTS_PER_INTEGRATION = 5;
export const MAX_ENDPOINTS_PER_ORGANIZATION = 10;
export const DELIVERY_LIST_LIMIT = 50;

/** Labels and the scope each event needs (design Section 5; database: app.webhook_event_scope). */
export const OUTGOING_EVENTS: Record<
  OutgoingEventType,
  { label: string; scope: "certificates.read" | "enrollments.read" | null }
> = {
  "certificate.issued": { label: "Certificate issued", scope: "certificates.read" },
  "certificate.revoked": { label: "Certificate revoked", scope: "certificates.read" },
  "certificate.expiring": {
    label: "Certificate expires within 30 days",
    scope: "certificates.read",
  },
  "certificate.expired": { label: "Certificate expired", scope: "certificates.read" },
  "enrollment.created": { label: "Learner enrolled", scope: "enrollments.read" },
  "enrollment.completed": { label: "Enrollment completed", scope: "enrollments.read" },
  "enrollment.withdrawn": { label: "Enrollment withdrawn", scope: "enrollments.read" },
  "training.overdue": { label: "Training overdue", scope: "enrollments.read" },
  "webhook.ping": { label: "Test (Send test button)", scope: null },
};

// --------------------------------------------------------------------------- types

export type EndpointStatus = "active" | "disabled";
export type DisabledReason = "by_admin" | "gone" | "too_many_failures";

export interface WebhookEndpointItem {
  id: string;
  integrationId: string;
  url: string;
  eventTypes: OutgoingEventType[];
  status: EndpointStatus;
  disabledReason: DisabledReason | null;
  consecutiveFailures: number;
  createdAt: Date;
  disabledAt: Date | null;
}

export interface EndpointSecretInfo {
  secretId: string;
  version: number;
  status: "active" | "retiring" | "revoked";
  createdAt: Date;
  retireAt: Date | null;
  revokedAt: Date | null;
}

export type DeliveryStatus =
  "pending" | "sending" | "retrying" | "succeeded" | "failed" | "dead_lettered";

/** One delivery as shown in the log: status and codes only, never the payload. */
export interface DeliveryInfo {
  id: string;
  eventType: OutgoingEventType;
  status: DeliveryStatus;
  attempts: number;
  maxAttempts: number;
  replayCount: number;
  lastHttpStatus: number | null;
  lastErrorCode: string | null;
  createdAt: Date;
  nextAttemptAt: Date;
  completedAt: Date | null;
}

export interface WebhookEndpointDetail {
  endpoint: WebhookEndpointItem;
  secrets: EndpointSecretInfo[];
  deliveries: DeliveryInfo[];
}

export interface IssuedEndpointSecret {
  /** Shown once by the caller; never stored in plain text, logged or returned again. */
  secret: string;
  secretId: string;
  version: number;
  rotated: boolean;
}

// -------------------------------------------------------------------------- input

const eventTypesSchema = z
  .array(z.enum(OUTGOING_EVENT_TYPES, { message: "Choose a supported event." }), {
    message: "Choose at least one event.",
  })
  .transform((values) => [...new Set(values)])
  .refine((values) => values.length >= 1, { message: "Choose at least one event." });

export const endpointInputSchema = z
  .object({
    url: z.string({ message: "Enter the address." }).max(2000, {
      message: "The address must be 500 characters or fewer.",
    }),
    eventTypes: eventTypesSchema,
  })
  .strict();

export type EndpointInput = z.infer<typeof endpointInputSchema>;

async function parseInput(input: unknown): Promise<EndpointInput> {
  const parsed = endpointInputSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "url");
      fieldErrors[key] ??= issue.message;
    }
    throw new ValidationError(Object.values(fieldErrors)[0] ?? "Check the form.", {
      fieldErrors,
    });
  }
  try {
    const url = await checkWebhookAddress(parsed.data.url);
    return { url, eventTypes: parsed.data.eventTypes };
  } catch (error) {
    if (error instanceof AddressRefusedError) {
      throw new ValidationError(error.message, { fieldErrors: { url: error.message } });
    }
    throw error;
  }
}

// ------------------------------------------------------------------------ helpers

const ctx = (caller: Caller) => ({ userId: caller.user.id, organizationId: caller.org.id });

/** Safe texts for messages raised by the 0060 functions (they never contain user data). */
const DB_MESSAGES: Record<string, string> = {
  "Only active integrations can get webhook endpoints":
    "Only active integrations can have webhook endpoints.",
  "Too many webhook endpoints": `An integration can have at most ${MAX_ENDPOINTS_PER_INTEGRATION} endpoints (${MAX_ENDPOINTS_PER_ORGANIZATION} per organization). Delete or reuse one first.`,
  "Choose between 1 and 9 events": "Choose at least one event.",
  "Two signing secrets exist already: revoke one first":
    "Two signing secrets exist already. Revoke one before creating another.",
  "The endpoint must be active and listen for webhook.ping":
    "To send a test, the endpoint must be active and include the Test event.",
  "Create a signing secret first": "Create a signing secret first.",
  "Too many test deliveries: try again later":
    "At most 5 tests per hour for each endpoint. Please try again later.",
  "Only failed deliveries can be sent again": "Only failed deliveries can be sent again.",
  "This delivery was sent again too often":
    "This delivery was already sent again 5 times and cannot be sent again.",
};
const SCOPE_MESSAGE = /^The integration needs the ([a-z.]+) scope for ([a-z.]+)$/;

/** Database failure -> a safe AppError. */
export function webhookErrorFor(
  error: unknown,
  notFound = "Webhook endpoint not found.",
): AppError {
  if (error instanceof AppError) return error;
  const db = databaseError(error);
  if (db) {
    const raw = db.rawMessage ?? "";
    if (db.code === "P0002") return new NotFoundError(notFound, { cause: error });
    if (db.code === "42501") {
      return new ForbiddenError("Only owners and admins can manage webhooks.", { cause: error });
    }
    if (DB_MESSAGES[raw]) {
      const message = DB_MESSAGES[raw];
      if (db.code === "53400") return new RateLimitedError(message, { cause: error });
      if (db.code === "22023") {
        return new ValidationError(message, { fieldErrors: { eventTypes: message }, cause: error });
      }
      return new RuleViolationError(message, { cause: error });
    }
    const scope = SCOPE_MESSAGE.exec(raw);
    if (db.code === "22023" && scope) {
      const label = OUTGOING_EVENTS[scope[2] as OutgoingEventType]?.label ?? "this event";
      const message = `"${label}" needs the integration's ${scope[1]} scope. Add the scope under Details first.`;
      return new ValidationError(message, { fieldErrors: { eventTypes: message }, cause: error });
    }
    if (db.code === "23505" && db.constraint === "webhook_endpoints_url_key") {
      const message = "This integration already has an endpoint with this address.";
      return new ConflictError(message, { fieldErrors: { url: message }, cause: error });
    }
    if (db.code === "23514" && db.constraint === "webhook_endpoints_url_format") {
      const message = "This address is not allowed. Use a public https:// address.";
      return new ValidationError(message, { fieldErrors: { url: message }, cause: error });
    }
  }
  return fromDatabaseError(error) ?? toAppError(error);
}

async function inDb<T>(caller: Caller, fn: (tx: Tx) => Promise<T>, notFound?: string): Promise<T> {
  try {
    return await withDbContext(ctx(caller), fn);
  } catch (error) {
    throw webhookErrorFor(error, notFound);
  }
}

/** Owner or admin of the caller's organization (the database checks it again). */
function requireManager(caller: Caller): void {
  if (caller.role !== "owner" && caller.role !== "admin") {
    throw new ForbiddenError("Only owners and admins can manage webhooks.");
  }
}

function requireIds(...ids: string[]): void {
  if (!ids.every((id) => uuidSchema.safeParse(id).success)) {
    throw new NotFoundError("Webhook endpoint not found.");
  }
}

const date = (v: unknown) => (v instanceof Date ? v : new Date(String(v)));
const maybeDate = (v: unknown) => (v === null || v === undefined ? null : date(v));

const endpointColumns = {
  id: webhookEndpoints.id,
  integrationId: webhookEndpoints.integrationId,
  url: webhookEndpoints.url,
  eventTypes: webhookEndpoints.eventTypes,
  status: webhookEndpoints.status,
  disabledReason: webhookEndpoints.disabledReason,
  consecutiveFailures: webhookEndpoints.consecutiveFailures,
  createdAt: webhookEndpoints.createdAt,
  disabledAt: webhookEndpoints.disabledAt,
};

function toEndpoint(row: {
  id: string;
  integrationId: string;
  url: string;
  eventTypes: string[];
  status: string;
  disabledReason: string | null;
  consecutiveFailures: number;
  createdAt: Date;
  disabledAt: Date | null;
}): WebhookEndpointItem {
  return {
    ...row,
    eventTypes: row.eventTypes as OutgoingEventType[],
    status: row.status as EndpointStatus,
    disabledReason: row.disabledReason as DisabledReason | null,
    consecutiveFailures: Number(row.consecutiveFailures),
  };
}

/** The endpoint, only if it belongs to this organization AND this integration. */
async function loadEndpoint(
  tx: Tx,
  caller: Caller,
  integrationId: string,
  endpointId: string,
): Promise<WebhookEndpointItem> {
  const [row] = await tx
    .select(endpointColumns)
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.organizationId, caller.org.id),
        eq(webhookEndpoints.integrationId, integrationId),
        eq(webhookEndpoints.id, endpointId),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError("Webhook endpoint not found.");
  return toEndpoint(row);
}

// --------------------------------------------------------------------------- reads

export async function listWebhookEndpoints(
  caller: Caller,
  integrationId: string,
): Promise<WebhookEndpointItem[]> {
  requireManager(caller);
  requireIds(integrationId);
  const rows = await inDb(caller, (tx) =>
    tx
      .select(endpointColumns)
      .from(webhookEndpoints)
      .where(
        and(
          eq(webhookEndpoints.organizationId, caller.org.id),
          eq(webhookEndpoints.integrationId, integrationId),
        ),
      )
      .orderBy(webhookEndpoints.createdAt, webhookEndpoints.id),
  );
  return rows.map(toEndpoint);
}

export async function getWebhookEndpoint(
  caller: Caller,
  integrationId: string,
  endpointId: string,
): Promise<WebhookEndpointDetail> {
  requireManager(caller);
  requireIds(integrationId, endpointId);
  return inDb(caller, async (tx) => {
    const endpoint = await loadEndpoint(tx, caller, integrationId, endpointId);
    // app.webhook_endpoint_secret_list checks owner/admin itself and returns no key material.
    const secrets = await tx.execute<Record<string, unknown>>(
      sql`SELECT * FROM app.webhook_endpoint_secret_list(${caller.org.id}::uuid, ${endpointId}::uuid)`,
    );
    const deliveries = await tx
      .select({
        id: webhookDeliveries.id,
        eventType: outgoingEvents.eventType,
        status: webhookDeliveries.status,
        attempts: webhookDeliveries.attempts,
        maxAttempts: webhookDeliveries.maxAttempts,
        replayCount: webhookDeliveries.replayCount,
        lastHttpStatus: webhookDeliveries.lastHttpStatus,
        lastErrorCode: webhookDeliveries.lastErrorCode,
        createdAt: webhookDeliveries.createdAt,
        nextAttemptAt: webhookDeliveries.nextAttemptAt,
        completedAt: webhookDeliveries.completedAt,
      })
      .from(webhookDeliveries)
      .innerJoin(
        outgoingEvents,
        and(
          eq(outgoingEvents.organizationId, webhookDeliveries.organizationId),
          eq(outgoingEvents.id, webhookDeliveries.eventId),
        ),
      )
      .where(
        and(
          eq(webhookDeliveries.organizationId, caller.org.id),
          eq(webhookDeliveries.endpointId, endpointId),
        ),
      )
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(DELIVERY_LIST_LIMIT);
    return {
      endpoint,
      secrets: secrets.rows.map((r) => ({
        secretId: String(r.secret_id),
        version: Number(r.version),
        status: r.status as EndpointSecretInfo["status"],
        createdAt: date(r.created_at),
        retireAt: maybeDate(r.retire_at),
        revokedAt: maybeDate(r.revoked_at),
      })),
      deliveries: deliveries.map((d) => ({
        ...d,
        eventType: d.eventType as OutgoingEventType,
        status: d.status as DeliveryStatus,
        attempts: Number(d.attempts),
        maxAttempts: Number(d.maxAttempts),
        replayCount: Number(d.replayCount),
        lastHttpStatus: d.lastHttpStatus === null ? null : Number(d.lastHttpStatus),
      })),
    };
  });
}

// -------------------------------------------------------------------------- writes

export async function createWebhookEndpoint(
  caller: Caller,
  integrationId: string,
  input: unknown,
): Promise<{ id: string }> {
  requireManager(caller);
  requireIds(integrationId);
  const value = await parseInput(input);
  const id = await inDb(
    caller,
    async (tx) => {
      const r = await tx.execute<{ id: string }>(
        sql`SELECT app.webhook_endpoint_create(${caller.org.id}::uuid, ${integrationId}::uuid,
                   ${value.url}, ${textArray(value.eventTypes)}::text[]) AS id`,
      );
      return String(r.rows[0].id);
    },
    "Integration not found.",
  );
  return { id };
}

/** Changes address and events. The address is checked again on EVERY update. */
export async function updateWebhookEndpoint(
  caller: Caller,
  integrationId: string,
  endpointId: string,
  input: unknown,
): Promise<{ urlChanged: boolean }> {
  requireManager(caller);
  requireIds(integrationId, endpointId);
  const value = await parseInput(input);
  return inDb(caller, async (tx) => {
    const current = await loadEndpoint(tx, caller, integrationId, endpointId);
    await tx.execute(
      sql`SELECT app.webhook_endpoint_update(${caller.org.id}::uuid, ${endpointId}::uuid,
                 ${value.url}, ${textArray(value.eventTypes)}::text[])`,
    );
    return { urlChanged: current.url !== value.url };
  });
}

export async function setWebhookEndpointActive(
  caller: Caller,
  integrationId: string,
  endpointId: string,
  active: boolean,
): Promise<void> {
  requireManager(caller);
  requireIds(integrationId, endpointId);
  await inDb(caller, async (tx) => {
    await loadEndpoint(tx, caller, integrationId, endpointId);
    await tx.execute(
      sql`SELECT app.webhook_endpoint_set_active(${caller.org.id}::uuid, ${endpointId}::uuid, ${active})`,
    );
  });
}

/**
 * Create (or rotate to) a new signing secret: generate -> KMS seal -> PostgreSQL. A previous
 * active secret signs too for 7 days ("retiring"). Nothing is stored if a step fails.
 */
export async function issueEndpointSigningSecret(
  caller: Caller,
  integrationId: string,
  endpointId: string,
): Promise<IssuedEndpointSecret> {
  requireManager(caller);
  requireIds(integrationId, endpointId);
  const before = await inDb(caller, async (tx) => {
    await loadEndpoint(tx, caller, integrationId, endpointId);
    const r = await tx.execute<{ status: string }>(
      sql`SELECT status FROM app.webhook_endpoint_secret_list(${caller.org.id}::uuid, ${endpointId}::uuid)`,
    );
    return r.rows.map((row) => row.status);
  });
  if (before.filter((s) => s !== "revoked").length >= 2) {
    throw new RuleViolationError(
      DB_MESSAGES["Two signing secrets exist already: revoke one first"],
    );
  }
  const services = getIntegrationServices();
  if (!services) {
    throw new UnavailableError(
      "The key service is not configured on this server. No signing secret was created.",
    );
  }
  if (!secretIssueLimiter.take(caller.user.id)) {
    throw new RateLimitedError(
      "Too many secrets were created just now. Please wait a few minutes.",
    );
  }
  const secretId = randomUUID();
  const secret = generateSigningSecret();
  let sealed: SealedSecret;
  try {
    sealed = await sealOutgoingSigningSecret(
      services.kms,
      { organizationId: caller.org.id, endpointId, secretId },
      secret,
      { signal: AbortSignal.timeout(KMS_TIMEOUT_MS) },
    );
  } catch (error) {
    log.warn(
      { endpointId, code: error instanceof KmsError ? error.code : undefined },
      "Webhook signing secret could not be sealed",
    );
    throw new UnavailableError(
      "The key service is not available right now. No signing secret was created.",
      { cause: error },
    );
  }
  const version = await inDb(caller, async (tx) => {
    await loadEndpoint(tx, caller, integrationId, endpointId);
    const r = await tx.execute<{ v: number }>(
      sql`SELECT app.webhook_endpoint_secret_add(${caller.org.id}::uuid, ${endpointId}::uuid,
                 ${secretId}::uuid, ${sealed.kmsKeyArn}, ${sealed.encryptedDataKey}::bytea,
                 ${sealed.iv}::bytea, ${sealed.ciphertext}::bytea, ${sealed.authTag}::bytea) AS v`,
    );
    return Number(r.rows[0].v);
  });
  return { secret, secretId, version, rotated: before.includes("active") };
}

/** Revoke: effective at once (the claim signs only with active and retiring secrets). */
export async function revokeEndpointSigningSecret(
  caller: Caller,
  integrationId: string,
  endpointId: string,
  secretId: string,
): Promise<void> {
  requireManager(caller);
  requireIds(integrationId, endpointId, secretId);
  await inDb(
    caller,
    async (tx) => {
      await loadEndpoint(tx, caller, integrationId, endpointId);
      await tx.execute(
        sql`SELECT app.webhook_endpoint_secret_revoke(${caller.org.id}::uuid, ${endpointId}::uuid, ${secretId}::uuid)`,
      );
    },
    "Signing secret not found.",
  );
}

/** Queues one webhook.ping delivery for this endpoint (at most 5 per hour). */
export async function sendWebhookTest(
  caller: Caller,
  integrationId: string,
  endpointId: string,
): Promise<void> {
  requireManager(caller);
  requireIds(integrationId, endpointId);
  await inDb(caller, async (tx) => {
    await loadEndpoint(tx, caller, integrationId, endpointId);
    await tx.execute(
      sql`SELECT app.webhook_endpoint_send_ping(${caller.org.id}::uuid, ${endpointId}::uuid)`,
    );
  });
}

/**
 * Sends a failed or dead-lettered delivery again (same delivery id, current address). Only a
 * delivery of THIS endpoint: a delivery id of another endpoint or organization is "not found".
 */
export async function replayWebhookDelivery(
  caller: Caller,
  integrationId: string,
  endpointId: string,
  deliveryId: string,
): Promise<void> {
  requireManager(caller);
  requireIds(integrationId, endpointId, deliveryId);
  await inDb(
    caller,
    async (tx) => {
      await loadEndpoint(tx, caller, integrationId, endpointId);
      const [own] = await tx
        .select({ id: webhookDeliveries.id })
        .from(webhookDeliveries)
        .where(
          and(
            eq(webhookDeliveries.organizationId, caller.org.id),
            eq(webhookDeliveries.endpointId, endpointId),
            eq(webhookDeliveries.id, deliveryId),
          ),
        )
        .limit(1);
      if (!own) throw new NotFoundError("Delivery not found.");
      await tx.execute(
        sql`SELECT app.webhook_delivery_replay(${caller.org.id}::uuid, ${deliveryId}::uuid)`,
      );
    },
    "Delivery not found.",
  );
}

/** A PostgreSQL text[] literal of catalogue values (they contain only [a-z.]). */
function textArray(values: readonly string[]): string {
  if (!values.every((v) => /^[a-z.]+$/.test(v))) throw new ValidationError("Invalid event.");
  return `{${values.join(",")}}`;
}
