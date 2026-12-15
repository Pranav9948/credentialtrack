import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { withDbContext } from "@/server/db/context";
import {
  integrationApiClients,
  integrations,
  memberships,
  users,
  type IntegrationStatus,
  type MemberRole,
} from "@/server/db/schema";
import {
  AppError,
  NotFoundError,
  RateLimitedError,
  RuleViolationError,
  UnavailableError,
  ValidationError,
  databaseError,
  fromDatabaseError,
  toAppError,
} from "@/server/errors";
import { logger } from "@/server/log/logger";
import { createRateLimiter } from "@/server/rate-limit";
import { CognitoError, reservedClientName, type CreatedClientSecret } from "./cognito";
import { getIntegrationServices, type IntegrationServices } from "./config";
import { generateSigningSecret, sealSigningSecret, type SealedSecret } from "./envelope";
import { KmsError } from "./kms";
import {
  clientIdSchema,
  clientSecretIdSchema,
  integrationInputSchema,
  textArrayLiteral,
  uuidSchema,
} from "./schemas";

/**
 * Integrations admin (Stage 13.2, design Sections 5, 6, 13). Coordinates PostgreSQL (the source
 * of truth), KMS (signing secrets) and Cognito (API credentials).
 *
 * - Every function takes the caller ALREADY checked for integrations:manage (Owner/Admin) by the
 *   Server Action; the database functions check Owner/Admin and the organization again.
 * - Secrets (Cognito client secrets, signing secrets) are returned ONCE to the caller and are
 *   never stored, logged or audited. Plaintext data keys are zeroed by envelope.ts.
 * - Order of steps (failure handling):
 *     issue API credential   reserve (PG) -> create client (Cognito) -> confirm (PG). A failed
 *                            confirm records the client for deletion (0051) and deletes it now if
 *                            it can; an unanswered create is left to the reservation's expiry.
 *     change scopes          PostgreSQL first (narrowing is effective at once), then Cognito; a
 *                            failed Cognito update is reported and can be retried.
 *     revoke / archive       PostgreSQL first (effective at once; a trigger records the Cognito
 *                            deletion durably), then the clean-up runs.
 *     rotate API secret      record the change (PG, 0053) -> Cognito -> finish (PG, completion
 *                            audit in the same transaction). An unrecorded new secret is deleted
 *                            again; unfinished changes are completed by the recovery runner.
 *     signing secret         KMS seal -> PostgreSQL. Nothing is stored if either step fails.
 * - The web app never decrypts (no KMS Decrypt) and never lists Cognito clients.
 */

type Caller = { user: { id: string }; org: { id: string } };
type Tx = Parameters<Parameters<typeof withDbContext>[1]>[0];

const CALL_TIMEOUT_MS = 10_000;
const signal = () => AbortSignal.timeout(CALL_TIMEOUT_MS);
const ctx = (caller: Caller) => ({ userId: caller.user.id, organizationId: caller.org.id });

/** Secret-issuing actions per user: 10 per 10 minutes (per server process). */
export const secretIssueLimiter = createRateLimiter({ max: 10, windowMs: 10 * 60_000 });
/** Opportunistic clean-up when the page is opened: once a minute per organization. */
export const pageCleanupLimiter = createRateLimiter({ max: 1, windowMs: 60_000 });

const log = logger.child({ component: "integrations-admin" });

// ------------------------------------------------------------------------ helpers

/** Database failure -> a safe AppError (P0002 -> not found). */
export function integrationErrorFor(error: unknown, notFound = "Integration not found."): AppError {
  if (error instanceof AppError) return error;
  const db = databaseError(error);
  if (db?.code === "P0002") return new NotFoundError(notFound, { cause: error });
  return fromDatabaseError(error) ?? toAppError(error);
}

async function inDb<T>(caller: Caller, fn: (tx: Tx) => Promise<T>, notFound?: string): Promise<T> {
  try {
    return await withDbContext(ctx(caller), fn);
  } catch (error) {
    throw integrationErrorFor(error, notFound);
  }
}

function requireServices(): IntegrationServices {
  const services = getIntegrationServices();
  if (!services) {
    throw new UnavailableError(
      "Integration credentials are not configured on this server. Nothing was issued.",
    );
  }
  return services;
}

function takeIssueSlot(caller: Caller): void {
  if (!secretIssueLimiter.take(caller.user.id)) {
    throw new RateLimitedError(
      "Too many credentials were issued just now. Please wait a few minutes.",
    );
  }
}

/** Runs a best-effort step; never throws (failures are logged by name only). */
async function attempt<T>(step: string, fields: Record<string, unknown>, fn: () => Promise<T>) {
  try {
    return { ok: true as const, value: await fn() };
  } catch (error) {
    log.error(
      { ...fields, step, errorName: (error as Error)?.name ?? "unknown", code: codeOf(error) },
      "Integration step failed",
    );
    return { ok: false as const };
  }
}

function codeOf(error: unknown): string | undefined {
  if (error instanceof CognitoError || error instanceof KmsError) return error.code;
  return databaseError(error)?.code;
}

/** "Cognito answered and refused" vs "we do not know whether it happened". */
const definitelyNotDone = (error: unknown) =>
  error instanceof CognitoError && error.code !== "unavailable";

function cognitoProblem(error: unknown, whatFailed: string): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof CognitoError) {
    switch (error.code) {
      case "limit_exceeded":
        return new RuleViolationError(
          "This credential already has two secrets. Finish the rotation first.",
          { cause: error },
        );
      case "last_secret":
        return new RuleViolationError("The last secret of a credential cannot be deleted.", {
          cause: error,
        });
      case "not_found":
        return new NotFoundError("The credential was not found in the credential service.", {
          cause: error,
        });
      case "throttled":
        return new RateLimitedError(
          `The credential service is busy. ${whatFailed} Please try again shortly.`,
          { cause: error },
        );
      default:
        return new UnavailableError(
          `The credential service is not available right now. ${whatFailed}`,
          { cause: error },
        );
    }
  }
  return integrationErrorFor(error);
}

// --------------------------------------------------------------------------- reads

export interface IntegrationRow {
  id: string;
  publicId: string;
  name: string;
  status: IntegrationStatus;
  scopes: string[];
  eventTypes: string[];
  actingUserId: string;
  createdAt: Date;
  disabledAt: Date | null;
  archivedAt: Date | null;
}

export interface IntegrationListItem extends IntegrationRow {
  actingUserName: string | null;
  activeApiClients: number;
}

const integrationColumns = {
  id: integrations.id,
  publicId: integrations.publicId,
  name: integrations.name,
  status: integrations.status,
  scopes: integrations.scopes,
  eventTypes: integrations.allowedEventTypes,
  actingUserId: integrations.actingUserId,
  createdAt: integrations.createdAt,
  disabledAt: integrations.disabledAt,
  archivedAt: integrations.archivedAt,
};

export async function listIntegrations(caller: Caller): Promise<IntegrationListItem[]> {
  return inDb(caller, async (tx) => {
    const rows = await tx
      .select({ ...integrationColumns, actingUserName: users.name })
      .from(integrations)
      .leftJoin(users, eq(users.id, integrations.actingUserId))
      .where(eq(integrations.organizationId, caller.org.id))
      .orderBy(desc(integrations.createdAt), asc(integrations.id));
    const clients = await tx
      .select({ integrationId: integrationApiClients.integrationId, n: count() })
      .from(integrationApiClients)
      .where(
        and(
          eq(integrationApiClients.organizationId, caller.org.id),
          eq(integrationApiClients.status, "active"),
        ),
      )
      .groupBy(integrationApiClients.integrationId);
    const active = new Map(clients.map((c) => [c.integrationId, Number(c.n)]));
    return rows.map((r) => ({ ...r, activeApiClients: active.get(r.id) ?? 0 }));
  });
}

export interface ApiClientInfo {
  apiClientId: string;
  cognitoClientId: string;
  status: "active" | "revoked";
  createdAt: Date;
  revokedAt: Date | null;
  clientName: string | null;
}

export interface SigningSecretInfo {
  secretId: string;
  version: number;
  status: "active" | "retiring" | "revoked";
  createdAt: Date;
  retireAt: Date | null;
  revokedAt: Date | null;
}

export interface CleanupTaskInfo {
  taskId: string;
  kind: "create" | "delete";
  state: "open" | "needs_attention";
  attempts: number;
  nextAttemptAt: Date;
  lastErrorCode: string | null;
  createdAt: Date;
}

/** An unfinished API client-secret change (0053): IDs and states only. */
export interface SecretOperationInfo {
  operationId: string;
  cognitoClientId: string;
  kind: "add" | "delete";
  state: "pending" | "needs_attention";
  attempts: number;
  nextAttemptAt: Date;
  lastErrorCode: string | null;
  createdAt: Date;
}

export interface ManagerOption {
  userId: string;
  name: string;
  role: MemberRole;
}

export interface IntegrationDetail {
  integration: IntegrationRow;
  apiClients: ApiClientInfo[];
  signingSecrets: SigningSecretInfo[];
  cleanupTasks: CleanupTaskInfo[];
  secretOperations: SecretOperationInfo[];
  /** Active Owners/Admins (possible acting members). */
  managers: ManagerOption[];
  actingUserName: string | null;
}

const date = (v: unknown) => (v instanceof Date ? v : new Date(String(v)));
const maybeDate = (v: unknown) => (v === null || v === undefined ? null : date(v));

export async function getIntegration(
  caller: Caller,
  integrationId: string,
): Promise<IntegrationDetail> {
  if (!uuidSchema.safeParse(integrationId).success)
    throw new NotFoundError("Integration not found.");
  return inDb(caller, async (tx) => {
    const [integration] = await tx
      .select(integrationColumns)
      .from(integrations)
      .where(
        and(eq(integrations.organizationId, caller.org.id), eq(integrations.id, integrationId)),
      )
      .limit(1);
    if (!integration) throw new NotFoundError("Integration not found.");

    const clients = await tx.execute<Record<string, unknown>>(
      sql`SELECT * FROM app.integration_api_client_list(${caller.org.id}::uuid, ${integrationId}::uuid)`,
    );
    const secrets = await tx.execute<Record<string, unknown>>(
      sql`SELECT * FROM app.integration_signing_secret_list(${caller.org.id}::uuid, ${integrationId}::uuid)`,
    );
    const tasks = await tx.execute<Record<string, unknown>>(
      sql`SELECT * FROM app.integration_cognito_task_list(${caller.org.id}::uuid, ${integrationId}::uuid)`,
    );
    const ops = await tx.execute<Record<string, unknown>>(
      sql`SELECT * FROM app.integration_api_secret_op_list(${caller.org.id}::uuid, ${integrationId}::uuid)`,
    );
    const managers = await tx
      .select({ userId: memberships.userId, name: users.name, role: memberships.role })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(
        and(
          eq(memberships.organizationId, caller.org.id),
          eq(memberships.status, "active"),
          inArray(memberships.role, ["owner", "admin"]),
        ),
      )
      .orderBy(asc(users.name), asc(memberships.userId));
    const [acting] = await tx
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, integration.actingUserId))
      .limit(1);

    return {
      integration,
      apiClients: clients.rows.map((r) => ({
        apiClientId: String(r.api_client_id),
        cognitoClientId: String(r.cognito_client_id),
        status: r.status as ApiClientInfo["status"],
        createdAt: date(r.created_at),
        revokedAt: maybeDate(r.revoked_at),
        clientName: (r.client_name as string | null) ?? null,
      })),
      signingSecrets: secrets.rows.map((r) => ({
        secretId: String(r.secret_id),
        version: Number(r.version),
        status: r.status as SigningSecretInfo["status"],
        createdAt: date(r.created_at),
        retireAt: maybeDate(r.retire_at),
        revokedAt: maybeDate(r.revoked_at),
      })),
      cleanupTasks: tasks.rows.map((r) => ({
        taskId: String(r.task_id),
        kind: r.kind as CleanupTaskInfo["kind"],
        state: r.state as CleanupTaskInfo["state"],
        attempts: Number(r.attempts),
        nextAttemptAt: date(r.next_attempt_at),
        lastErrorCode: (r.last_error_code as string | null) ?? null,
        createdAt: date(r.created_at),
      })),
      secretOperations: ops.rows.map((r) => ({
        operationId: String(r.op_id),
        cognitoClientId: String(r.cognito_client_id),
        kind: r.kind as SecretOperationInfo["kind"],
        state: r.state as SecretOperationInfo["state"],
        attempts: Number(r.attempts),
        nextAttemptAt: date(r.next_attempt_at),
        lastErrorCode: (r.last_error_code as string | null) ?? null,
        createdAt: date(r.created_at),
      })),
      managers: managers.map((m) => ({ userId: m.userId, name: m.name, role: m.role })),
      actingUserName: acting?.name ?? null,
    };
  });
}

export type ClientSecretStatus =
  | { status: "ok"; secrets: { secretId: string; createdAt: Date | null }[] }
  | { status: "not_configured" }
  | { status: "unavailable" };

/**
 * The Cognito secrets (ids and dates, never values) of the given ACTIVE clients of an integration.
 * Only clients that PostgreSQL lists as active for this organization are asked about.
 */
export async function getClientSecretStatus(
  caller: Caller,
  integrationId: string,
  clientIds: readonly string[],
): Promise<Record<string, ClientSecretStatus>> {
  const services = getIntegrationServices();
  const known = await inDb(caller, (tx) =>
    tx
      .select({ id: integrationApiClients.cognitoClientId })
      .from(integrationApiClients)
      .where(
        and(
          eq(integrationApiClients.organizationId, caller.org.id),
          eq(integrationApiClients.integrationId, integrationId),
          eq(integrationApiClients.status, "active"),
        ),
      ),
  );
  const allowed = clientIds.filter((id) => known.some((k) => k.id === id));
  const entries = await Promise.all(
    allowed.map(async (clientId): Promise<[string, ClientSecretStatus]> => {
      if (!services) return [clientId, { status: "not_configured" }];
      try {
        const secrets = await services.cognito.listClientSecrets(clientId, { signal: signal() });
        return [clientId, { status: "ok", secrets }];
      } catch (error) {
        log.warn({ integrationId, code: codeOf(error) }, "Could not read the credential's secrets");
        return [clientId, { status: "unavailable" }];
      }
    }),
  );
  return Object.fromEntries(entries);
}

/** Non-archived integrations by acting member (for the members page: who must be reassigned). */
export async function actingIntegrationsByUser(
  caller: Caller,
): Promise<Record<string, { id: string; name: string }[]>> {
  const rows = await inDb(caller, (tx) =>
    tx
      .select({ id: integrations.id, name: integrations.name, userId: integrations.actingUserId })
      .from(integrations)
      .where(
        and(eq(integrations.organizationId, caller.org.id), ne(integrations.status, "archived")),
      )
      .orderBy(asc(integrations.name)),
  );
  const byUser: Record<string, { id: string; name: string }[]> = {};
  for (const r of rows) (byUser[r.userId] ??= []).push({ id: r.id, name: r.name });
  return byUser;
}

async function loadIntegration(tx: Tx, caller: Caller, integrationId: string) {
  if (!uuidSchema.safeParse(integrationId).success)
    throw new NotFoundError("Integration not found.");
  const [row] = await tx
    .select(integrationColumns)
    .from(integrations)
    .where(and(eq(integrations.organizationId, caller.org.id), eq(integrations.id, integrationId)))
    .limit(1);
  if (!row) throw new NotFoundError("Integration not found.");
  return row;
}

async function loadActiveClient(tx: Tx, caller: Caller, integrationId: string, clientId: string) {
  const integration = await loadIntegration(tx, caller, integrationId);
  if (!clientIdSchema.safeParse(clientId).success)
    throw new NotFoundError("API credential not found.");
  if (integration.status === "archived") {
    throw new RuleViolationError("Archived integrations cannot be changed.");
  }
  const [client] = await tx
    .select({ id: integrationApiClients.id })
    .from(integrationApiClients)
    .where(
      and(
        eq(integrationApiClients.organizationId, caller.org.id),
        eq(integrationApiClients.integrationId, integrationId),
        eq(integrationApiClients.cognitoClientId, clientId),
        eq(integrationApiClients.status, "active"),
      ),
    )
    .limit(1);
  if (!client) throw new NotFoundError("API credential not found.");
  return { integration, apiClientId: client.id };
}

// --------------------------------------------------------------- integration lifecycle

function parseInput(input: unknown) {
  const parsed = integrationInputSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues)
      fieldErrors[String(issue.path[0] ?? "_")] ??= issue.message;
    throw new ValidationError("Please check the highlighted fields.", { fieldErrors });
  }
  return parsed.data;
}

export async function createIntegration(caller: Caller, input: unknown): Promise<{ id: string }> {
  const data = parseInput(input);
  return inDb(caller, async (tx) => {
    const result = await tx.execute<{ id: string }>(
      sql`SELECT app.integration_create(${caller.org.id}::uuid, ${data.name},
                 ${textArrayLiteral(data.scopes)}::text[], ${textArrayLiteral(data.eventTypes)}::text[]) AS id`,
    );
    return { id: result.rows[0].id };
  });
}

export type CognitoSyncResult =
  | { status: "done"; updated: number }
  | { status: "not_needed" }
  | { status: "not_configured"; pending: number }
  | { status: "failed"; failed: number; total: number };

/**
 * Name, scopes and event types. PostgreSQL first (a removed scope is refused at the next API
 * request), then every active Cognito client gets the full new configuration. The result says
 * honestly whether Cognito was updated.
 */
export async function updateIntegration(
  caller: Caller,
  integrationId: string,
  input: unknown,
): Promise<{ sync: CognitoSyncResult }> {
  const data = parseInput(input);
  await inDb(caller, async (tx) => {
    await loadIntegration(tx, caller, integrationId);
    const [active] = await tx
      .select({ n: count() })
      .from(integrationApiClients)
      .where(
        and(
          eq(integrationApiClients.organizationId, caller.org.id),
          eq(integrationApiClients.integrationId, integrationId),
          eq(integrationApiClients.status, "active"),
        ),
      );
    if (Number(active?.n ?? 0) > 0 && data.scopes.length === 0) {
      throw new ValidationError("Please check the highlighted fields.", {
        fieldErrors: {
          scopes: "Keep at least one API scope while API credentials exist, or revoke them first.",
        },
      });
    }
    await tx.execute(
      sql`SELECT app.integration_update(${caller.org.id}::uuid, ${integrationId}::uuid, ${data.name},
                 ${textArrayLiteral(data.scopes)}::text[], ${textArrayLiteral(data.eventTypes)}::text[])`,
    );
  });
  return { sync: await syncApiClients(caller, integrationId) };
}

/** Pushes the integration's current scopes to each active Cognito client (also "Retry sync"). */
export async function syncApiClients(
  caller: Caller,
  integrationId: string,
): Promise<CognitoSyncResult> {
  const { integration, clients } = await inDb(caller, async (tx) => {
    const row = await loadIntegration(tx, caller, integrationId);
    const list = await tx.execute<{
      cognito_client_id: string;
      status: string;
      client_name: string | null;
    }>(
      sql`SELECT cognito_client_id, status, client_name
            FROM app.integration_api_client_list(${caller.org.id}::uuid, ${integrationId}::uuid)`,
    );
    return { integration: row, clients: list.rows.filter((c) => c.status === "active") };
  });
  if (clients.length === 0) return { status: "not_needed" };
  const services = getIntegrationServices();
  if (!services) return { status: "not_configured", pending: clients.length };
  let failed = 0;
  for (const client of clients) {
    const done = await attempt("cognito_update", { integrationId }, async () => {
      if (!client.client_name || integration.scopes.length === 0)
        throw new CognitoError("invalid_request");
      await services.cognito.updateClient(
        client.cognito_client_id,
        { name: client.client_name, scopes: integration.scopes },
        { signal: signal() },
      );
    });
    if (!done.ok) failed++;
  }
  return failed === 0
    ? { status: "done", updated: clients.length }
    : { status: "failed", failed, total: clients.length };
}

export async function disableIntegration(caller: Caller, integrationId: string): Promise<void> {
  if (!uuidSchema.safeParse(integrationId).success)
    throw new NotFoundError("Integration not found.");
  await inDb(caller, (tx) =>
    tx.execute(sql`SELECT app.integration_disable(${caller.org.id}::uuid, ${integrationId}::uuid)`),
  );
}

export async function enableIntegration(caller: Caller, integrationId: string): Promise<void> {
  if (!uuidSchema.safeParse(integrationId).success)
    throw new NotFoundError("Integration not found.");
  await inDb(caller, (tx) =>
    tx.execute(sql`SELECT app.integration_enable(${caller.org.id}::uuid, ${integrationId}::uuid)`),
  );
}

export async function reassignIntegration(
  caller: Caller,
  integrationId: string,
  newUserId: string,
): Promise<void> {
  if (!uuidSchema.safeParse(integrationId).success)
    throw new NotFoundError("Integration not found.");
  if (!uuidSchema.safeParse(newUserId).success) {
    throw new ValidationError("Choose an owner or admin.", {
      fieldErrors: { actingUserId: "Choose an owner or admin." },
    });
  }
  await inDb(caller, (tx) =>
    tx.execute(
      sql`SELECT app.integration_reassign(${caller.org.id}::uuid, ${integrationId}::uuid, ${newUserId}::uuid)`,
    ),
  );
}

/**
 * Final. PostgreSQL first: the integration is archived, every API client revoked (the 0051
 * trigger records each Cognito deletion), signing secrets revoked, open events failed. Then the
 * Cognito clean-up runs; what it cannot finish now stays recorded and is retried.
 */
export async function archiveIntegration(
  caller: Caller,
  integrationId: string,
): Promise<CleanupSummary> {
  if (!uuidSchema.safeParse(integrationId).success)
    throw new NotFoundError("Integration not found.");
  await inDb(caller, (tx) =>
    tx.execute(sql`SELECT app.integration_archive(${caller.org.id}::uuid, ${integrationId}::uuid)`),
  );
  return runCognitoCleanup(caller);
}

// ------------------------------------------------------------------- API credentials

export interface IssuedApiCredential {
  clientId: string;
  /** Shown once. */
  clientSecret: string;
  scopes: string[];
}

/** Issue a new API credential (Cognito app client). The secret is returned once. */
export async function issueApiCredential(
  caller: Caller,
  integrationId: string,
): Promise<IssuedApiCredential> {
  const integration = await inDb(caller, (tx) => loadIntegration(tx, caller, integrationId));
  if (integration.status === "archived") {
    throw new RuleViolationError("Archived integrations cannot get API credentials.");
  }
  if (integration.scopes.length === 0) {
    throw new RuleViolationError("Choose at least one API scope before issuing API credentials.");
  }
  const services = requireServices();
  takeIssueSlot(caller);

  // 1. Reserve (durable: if anything below goes wrong, the reservation is never forgotten).
  const taskId = await inDb(caller, async (tx) => {
    const r = await tx.execute<{ t: string }>(
      sql`SELECT app.integration_api_client_reserve(${caller.org.id}::uuid, ${integrationId}::uuid) AS t`,
    );
    return r.rows[0].t;
  });
  const fields = { integrationId, taskId };

  // 2. Create the Cognito client under the reserved name.
  let created: { clientId: string; clientSecret: string };
  try {
    created = await services.cognito.createClient(
      { name: reservedClientName(taskId), scopes: integration.scopes },
      { signal: signal() },
    );
  } catch (error) {
    if (definitelyNotDone(error)) {
      // Cognito refused: nothing exists, close the reservation.
      await attempt("abandon_not_created", fields, () =>
        withDbContext(ctx(caller), (tx) =>
          tx.execute(
            sql`SELECT app.integration_api_client_abandon(${caller.org.id}::uuid, ${integrationId}::uuid,
                                                          ${taskId}::uuid, NULL)`,
          ),
        ),
      );
      if (error instanceof CognitoError && error.code === "throttled") {
        throw cognitoProblem(error, "No API credential was issued.");
      }
      // (limit_exceeded here is the user pool's client quota, not the two-secret limit.)
      throw new UnavailableError(
        "The credential service could not create the API credential. No API credential was issued.",
        { cause: error },
      );
    }
    // No answer: a client may or may not exist. The reservation stays recorded; once it expires
    // the clean-up worker finds any such client by its reserved name and deletes it. It can
    // never be used meanwhile (PostgreSQL has no row for it).
    log.warn(
      { ...fields, code: codeOf(error) },
      "API credential creation unanswered; left for clean-up",
    );
    throw new UnavailableError(
      "The credential service did not answer. No API credential was issued; anything partly created will be removed automatically.",
      { cause: error },
    );
  }

  // 3. Confirm in PostgreSQL (limit, audit). Only now is the credential usable.
  try {
    await withDbContext(ctx(caller), (tx) =>
      tx.execute(
        sql`SELECT app.integration_api_client_confirm(${caller.org.id}::uuid, ${integrationId}::uuid,
                                                      ${taskId}::uuid, ${created.clientId})`,
      ),
    );
  } catch (error) {
    // The Cognito client exists but PostgreSQL does not accept it: record it for deletion and
    // try to delete it now. The user is told that nothing was issued.
    const recorded = await attempt("abandon_created", fields, () =>
      withDbContext(ctx(caller), (tx) =>
        tx.execute(
          sql`SELECT app.integration_api_client_abandon(${caller.org.id}::uuid, ${integrationId}::uuid,
                                                        ${taskId}::uuid, ${created.clientId})`,
        ),
      ),
    );
    if (recorded.ok) {
      await attempt("cleanup_after_failed_confirm", fields, () => runCognitoCleanup(caller));
    } else {
      await attempt("delete_after_failed_confirm", fields, () =>
        services.cognito.deleteClient(created.clientId, { signal: signal() }),
      );
    }
    const safe = integrationErrorFor(error);
    const reason =
      safe.code === "INTERNAL" ? "The API credential could not be saved." : safe.message;
    throw new AppError(safe.code, `${reason} No API credential was issued.`, { cause: error });
  }

  return {
    clientId: created.clientId,
    clientSecret: created.clientSecret,
    scopes: integration.scopes,
  };
}

// ------------------------------------------- API client-secret operations (migration 0053)
//
// Every secret change is RECORDED in PostgreSQL ("begin", with its "requested" audit entry)
// BEFORE Cognito is called, and FINISHED afterwards ("finish" writes the completion audit
// entry in the same transaction). Cognito calls never run inside a database transaction. If
// the request cannot finish, the operation stays open and the recovery runner
// (runCognitoCleanup) completes or reverts it from what Cognito actually lists.

/** A recorded secret change and the lease that allows its holder to finish it. */
interface SecretOpLease {
  opId: string;
  lease: string;
}

type SecretOpOutcome = "added" | "reverted" | "deleted" | "already_gone" | "not_deleted";

/** Cognito secret IDs (never values) as a PostgreSQL text[] literal. IDs are validated first. */
function secretIdArray(ids: readonly string[]): string {
  for (const id of ids) {
    if (!clientSecretIdSchema.safeParse(id).success) throw new TypeError("unsafe secret id");
  }
  return `{${ids.map((id) => `"${id}"`).join(",")}}`;
}

const isCognito = (error: unknown, code: string) =>
  error instanceof CognitoError && error.code === code;

const cognitoCode = (error: unknown) =>
  error instanceof CognitoError ? `cognito_${error.code}` : "cognito_no_answer";

async function listSecretIds(
  services: IntegrationServices,
  clientId: string,
  whatFailed: string,
): Promise<string[]> {
  try {
    const secrets = await services.cognito.listClientSecrets(clientId, { signal: signal() });
    return secrets.map((s) => s.secretId);
  } catch (error) {
    throw cognitoProblem(error, whatFailed);
  }
}

async function beginSecretOp(
  caller: Caller,
  integrationId: string,
  clientId: string,
  kind: "add" | "delete",
  currentIds: readonly string[],
  targetId: string | null,
): Promise<SecretOpLease> {
  return inDb(
    caller,
    async (tx) => {
      const r = await tx.execute<{ op_id: string; lease_token: string }>(
        sql`SELECT * FROM app.integration_api_secret_op_begin(${caller.org.id}::uuid, ${integrationId}::uuid,
                 ${clientId}, ${kind}, ${secretIdArray(currentIds)}::text[], ${targetId}::text)`,
      );
      return { opId: r.rows[0].op_id, lease: r.rows[0].lease_token };
    },
    "API credential not found.",
  );
}

function finishSecretOp(
  caller: Caller,
  op: SecretOpLease,
  outcome: SecretOpOutcome,
  secretId: string | null,
  recovered: boolean,
) {
  return withDbContext(ctx(caller), (tx) =>
    tx.execute(
      sql`SELECT app.integration_api_secret_op_finish(${caller.org.id}::uuid, ${op.opId}::uuid,
               ${op.lease}::uuid, ${outcome}, ${secretId}::text, ${recovered}::boolean)`,
    ),
  );
}

function failSecretOp(caller: Caller, op: SecretOpLease, code: string) {
  return withDbContext(ctx(caller), (tx) =>
    tx.execute(
      sql`SELECT app.integration_api_secret_op_fail(${caller.org.id}::uuid, ${op.opId}::uuid,
               ${op.lease}::uuid, ${code})`,
    ),
  );
}

/** Finish, repeated once: finishing again with the same outcome is a no-op in the database. */
async function finishTwice(
  caller: Caller,
  op: SecretOpLease,
  outcome: SecretOpOutcome,
  secretId: string | null,
  fields: Record<string, unknown>,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  let lastError: unknown;
  for (let i = 0; i < 2; i++) {
    try {
      await finishSecretOp(caller, op, outcome, secretId, false);
      return { ok: true };
    } catch (error) {
      lastError = error;
      log.warn(
        { ...fields, step: "secret_op_finish", try: i + 1, code: codeOf(error) },
        "Secret change could not be recorded",
      );
    }
  }
  return { ok: false, error: lastError };
}

/** Is the operation still unfinished (state pending / needs_attention)? */
async function secretOpIsOpen(caller: Caller, integrationId: string, opId: string) {
  const rows = await withDbContext(ctx(caller), async (tx) => {
    const r = await tx.execute<{ op_id: string }>(
      sql`SELECT op_id FROM app.integration_api_secret_op_list(${caller.org.id}::uuid, ${integrationId}::uuid)`,
    );
    return r.rows;
  });
  return rows.some((row) => row.op_id === opId);
}

/**
 * Rotation step 1: a second secret for the same client (shown once).
 * begin (PostgreSQL) -> add secret (Cognito) -> finish "added" (PostgreSQL). If the new secret
 * cannot be recorded it is deleted again (it was never shown); if even that fails, the recovery
 * runner deletes it: it is the only secret that is neither known at begin nor recorded.
 */
export async function rotateApiCredentialSecret(
  caller: Caller,
  integrationId: string,
  clientId: string,
): Promise<{ secretId: string; clientSecret: string }> {
  if (!uuidSchema.safeParse(integrationId).success || !clientIdSchema.safeParse(clientId).success) {
    throw new NotFoundError("API credential not found.");
  }
  const services = requireServices();
  // Owner/Admin, archived and active-client checks before Cognito is called at all.
  await inDb(caller, (tx) => loadActiveClient(tx, caller, integrationId, clientId));
  takeIssueSlot(caller);
  const currentIds = await listSecretIds(services, clientId, "No new secret was issued.");
  // begin refuses (in this order): an unfinished change, a stale list, two secrets already.
  const op = await beginSecretOp(caller, integrationId, clientId, "add", currentIds, null);
  const fields = { integrationId, operationId: op.opId };

  let added: CreatedClientSecret;
  try {
    added = await services.cognito.addClientSecret(clientId, { signal: signal() });
  } catch (error) {
    if (definitelyNotDone(error)) {
      // Cognito answered and refused: nothing was added. (If this record fails, the runner
      // finds no unrecorded secret and closes the operation as reverted.)
      await attempt("rotation_refused", fields, () =>
        finishSecretOp(caller, op, "reverted", null, false),
      );
      throw cognitoProblem(error, "No new secret was issued.");
    }
    // No answer: a secret may or may not have been added. The runner checks Cognito.
    await attempt("rotation_no_answer", fields, () => failSecretOp(caller, op, cognitoCode(error)));
    throw new UnavailableError(
      "The credential service did not answer. No new secret was issued. If one was created, it " +
        "is removed automatically within a few minutes; you can try again after that.",
      { cause: error },
    );
  }

  const recorded = await finishTwice(caller, op, "added", added.secretId, fields);
  if (recorded.ok) return { secretId: added.secretId, clientSecret: added.clientSecret };

  // Cognito added the secret but PostgreSQL did not record it. A rollback cannot undo the
  // Cognito step: delete the secret again, but ONLY while the operation is provably still
  // open (this request holds its lease, so nobody else can mark it "added" meanwhile).
  const newSecretId = added.secretId;
  const open = await attempt("rotation_check_open", fields, () =>
    secretOpIsOpen(caller, integrationId, op.opId),
  );
  let removed = false;
  if (open.ok && open.value) {
    const deleted = await attempt("rotation_compensation", fields, async () => {
      try {
        await services.cognito.deleteClientSecret(clientId, newSecretId, { signal: signal() });
      } catch (error) {
        if (!isCognito(error, "not_found")) throw error; // already gone = removed
      }
    });
    removed = deleted.ok;
  }
  if (removed) {
    // If this record fails too, the runner closes the operation as reverted later.
    await attempt("rotation_reverted", fields, () =>
      finishSecretOp(caller, op, "reverted", null, false),
    );
    const safe = integrationErrorFor(recorded.error);
    const reason =
      safe.code === "INTERNAL" ? "The new secret could not be recorded." : safe.message;
    throw new AppError(safe.code, `${reason} No new secret was issued.`, {
      cause: recorded.error,
    });
  }
  if (open.ok && !open.value) {
    // Finished meanwhile (e.g. a "finish" that committed but whose answer was lost): never
    // delete a secret that may be recorded.
    log.error({ ...fields, step: "rotation_record" }, "Secret change state unclear after record");
    throw new UnavailableError(
      "The new secret could not be confirmed, so it is not shown. Check the credential's " +
        "secrets; if it lists two, finish the rotation as usual.",
      { cause: recorded.error },
    );
  }
  // Deleting failed too: release the lease so the runner removes the unrecorded secret soon.
  await attempt("rotation_release", fields, () => failSecretOp(caller, op, "record_failed"));
  log.error(
    { ...fields, step: "rotation_compensation" },
    "Unrecorded client secret left in Cognito",
  );
  throw new UnavailableError(
    "The new secret could not be recorded. It was never shown, so nobody has it, and it is " +
      "removed automatically within a few minutes. You can try again after that.",
    { cause: recorded.error },
  );
}

/**
 * Rotation step 2 ("Finish rotation"): delete one of the two secrets after the integrator has
 * switched. Tokens obtained with it stay valid until they expire (up to 15 minutes).
 * begin (PostgreSQL) -> delete secret (Cognito) -> finish (PostgreSQL). An unfinished deletion
 * is completed by the recovery runner.
 */
export async function finishApiCredentialRotation(
  caller: Caller,
  integrationId: string,
  clientId: string,
  secretId: string,
): Promise<void> {
  if (!clientSecretIdSchema.safeParse(secretId).success)
    throw new NotFoundError("Secret not found.");
  if (!uuidSchema.safeParse(integrationId).success || !clientIdSchema.safeParse(clientId).success) {
    throw new NotFoundError("API credential not found.");
  }
  const services = requireServices();
  await inDb(caller, (tx) => loadActiveClient(tx, caller, integrationId, clientId));
  const currentIds = await listSecretIds(services, clientId, "The secret was not deleted.");
  if (!currentIds.includes(secretId)) throw new NotFoundError("Secret not found.");
  if (currentIds.length < 2) {
    throw new RuleViolationError(
      "This credential has only one secret: there is no rotation to finish.",
    );
  }
  const op = await beginSecretOp(caller, integrationId, clientId, "delete", currentIds, secretId);
  const fields = { integrationId, operationId: op.opId };

  let outcome: SecretOpOutcome;
  try {
    await services.cognito.deleteClientSecret(clientId, secretId, { signal: signal() });
    outcome = "deleted";
  } catch (error) {
    if (isCognito(error, "not_found")) outcome = "already_gone";
    else if (isCognito(error, "last_secret")) outcome = "not_deleted";
    else {
      // Refused for another reason or no answer: the runner retries the requested deletion.
      log.warn({ ...fields, code: cognitoCode(error) }, "Client secret deletion not completed");
      await attempt("secret_delete_release", fields, () =>
        failSecretOp(caller, op, cognitoCode(error)),
      );
      throw new UnavailableError(
        "The credential service did not complete the deletion. It is retried automatically; " +
          "this page shows the progress.",
        { cause: error },
      );
    }
  }

  const recorded = await finishTwice(caller, op, outcome, null, fields);
  if (!recorded.ok) {
    await attempt("secret_delete_release", fields, () => failSecretOp(caller, op, "record_failed"));
    throw new UnavailableError(
      "The change could not be recorded yet. It is completed automatically within a few minutes.",
      { cause: recorded.error },
    );
  }
  if (outcome === "not_deleted") {
    throw new RuleViolationError("The last secret of a credential cannot be deleted.");
  }
}

/** "Retry" on a secret change that needs attention, then run the recovery. */
export async function retrySecretOperation(
  caller: Caller,
  operationId: string,
): Promise<CleanupSummary> {
  if (!uuidSchema.safeParse(operationId).success)
    throw new NotFoundError("Secret change not found.");
  await inDb(caller, (tx) =>
    tx.execute(
      sql`SELECT app.integration_api_secret_op_retry(${caller.org.id}::uuid, ${operationId}::uuid)`,
    ),
  );
  return runCognitoCleanup(caller);
}

export interface RevokeResult {
  /** Revocation in PostgreSQL: immediate and complete. */
  revoked: true;
  cleanup: CleanupSummary;
}

/** Revoke a whole API credential: refused by the API at once; Cognito client deleted after. */
export async function revokeApiCredential(
  caller: Caller,
  integrationId: string,
  clientId: string,
): Promise<RevokeResult> {
  if (!uuidSchema.safeParse(integrationId).success || !clientIdSchema.safeParse(clientId).success) {
    throw new NotFoundError("API credential not found.");
  }
  await inDb(
    caller,
    (tx) =>
      tx.execute(
        sql`SELECT app.integration_api_client_revoke(${caller.org.id}::uuid, ${integrationId}::uuid, ${clientId})`,
      ),
    "API credential not found.",
  );
  return { revoked: true, cleanup: await runCognitoCleanup(caller) };
}

// ------------------------------------------------------------------- signing secrets

export interface IssuedSigningSecret {
  /** Shown once. */
  secret: string;
  secretId: string;
  version: number;
}

/**
 * Issue (or rotate to) a new webhook signing secret: KMS envelope -> PostgreSQL. A previous
 * active secret becomes "retiring" for 7 days. Nothing is stored if either step fails.
 */
export async function issueSigningSecret(
  caller: Caller,
  integrationId: string,
): Promise<IssuedSigningSecret> {
  const integration = await inDb(caller, (tx) => loadIntegration(tx, caller, integrationId));
  if (integration.status === "archived") {
    throw new RuleViolationError("Archived integrations cannot get new secrets.");
  }
  const services = requireServices();
  takeIssueSlot(caller);
  const secretId = randomUUID();
  const secret = generateSigningSecret();
  let sealed: SealedSecret;
  try {
    sealed = await sealSigningSecret(
      services.kms,
      { organizationId: caller.org.id, integrationId, secretId },
      secret,
      { signal: signal() },
    );
  } catch (error) {
    log.warn({ integrationId, code: codeOf(error) }, "Signing secret could not be sealed");
    throw new UnavailableError(
      "The key service is not available right now. No signing secret was created.",
      {
        cause: error,
      },
    );
  }
  const version = await inDb(caller, async (tx) => {
    const r = await tx.execute<{ v: number }>(
      sql`SELECT app.integration_secret_add(${caller.org.id}::uuid, ${integrationId}::uuid, ${secretId}::uuid,
                 ${sealed.kmsKeyArn}, ${sealed.encryptedDataKey}::bytea, ${sealed.iv}::bytea,
                 ${sealed.ciphertext}::bytea, ${sealed.authTag}::bytea) AS v`,
    );
    return Number(r.rows[0].v);
  });
  return { secret, secretId, version };
}

/** Revoke a signing secret: immediate (ingest checks active secrets on every request). */
export async function revokeSigningSecret(
  caller: Caller,
  integrationId: string,
  secretId: string,
): Promise<void> {
  if (!uuidSchema.safeParse(integrationId).success || !uuidSchema.safeParse(secretId).success) {
    throw new NotFoundError("Signing secret not found.");
  }
  await inDb(
    caller,
    (tx) =>
      tx.execute(
        sql`SELECT app.integration_secret_revoke(${caller.org.id}::uuid, ${integrationId}::uuid, ${secretId}::uuid)`,
      ),
    "Signing secret not found.",
  );
}

// ---------------------------------------------------------------- Cognito clean-up

export interface CleanupSummary {
  status: "done" | "partial" | "not_configured" | "nothing_due";
  /** Cognito clients deleted (or found already gone). */
  deleted: number;
  /** Unfinished secret changes completed or reverted by the recovery (0053). */
  repaired: number;
  failed: number;
}

type ClaimedSecretOp = {
  op_id: string;
  integration_id: string;
  cognito_client_id: string;
  kind: "add" | "delete";
  secret_id: string | null;
  protected_secret_ids: string[];
  lease_token: string;
};

/**
 * Recovery of an unfinished "add": delete every secret that is neither known at begin nor
 * recorded (only this operation can have created it, and it was never shown). Recorded
 * secrets are never touched. A client that no longer exists has nothing left to remove.
 */
async function revertUnrecordedSecrets(
  services: IntegrationServices,
  op: ClaimedSecretOp,
): Promise<SecretOpOutcome> {
  const keep = new Set(op.protected_secret_ids);
  let ids: string[];
  try {
    ids = (
      await services.cognito.listClientSecrets(op.cognito_client_id, { signal: signal() })
    ).map((s) => s.secretId);
  } catch (error) {
    if (isCognito(error, "not_found")) return "reverted";
    throw error;
  }
  for (const id of ids) {
    if (keep.has(id)) continue;
    try {
      await services.cognito.deleteClientSecret(op.cognito_client_id, id, { signal: signal() });
    } catch (error) {
      if (!isCognito(error, "not_found")) throw error; // already gone = removed
    }
  }
  return "reverted";
}

/** Recovery of an unfinished "delete": finish the requested deletion from Cognito's facts. */
async function completeSecretDeletion(
  services: IntegrationServices,
  op: ClaimedSecretOp,
): Promise<SecretOpOutcome> {
  const target = op.secret_id;
  if (!target) throw new TypeError("delete operation without a secret");
  let ids: string[];
  try {
    ids = (
      await services.cognito.listClientSecrets(op.cognito_client_id, { signal: signal() })
    ).map((s) => s.secretId);
  } catch (error) {
    if (isCognito(error, "not_found")) return "already_gone";
    throw error;
  }
  if (!ids.includes(target)) return "already_gone";
  if (ids.length < 2) return "not_deleted";
  try {
    await services.cognito.deleteClientSecret(op.cognito_client_id, target, { signal: signal() });
    return "deleted";
  } catch (error) {
    if (isCognito(error, "not_found")) return "already_gone";
    if (isCognito(error, "last_secret")) return "not_deleted";
    throw error;
  }
}

/** Claims due unfinished secret changes of this organization and completes them. */
async function recoverSecretOperations(
  caller: Caller,
  services: IntegrationServices,
  limit: number,
): Promise<{ claimed: number; repaired: number; failed: number }> {
  const claimed = await inDb(caller, async (tx) => {
    const r = await tx.execute<ClaimedSecretOp>(
      sql`SELECT * FROM app.integration_api_secret_ops_claim(${caller.org.id}::uuid, ${limit}::integer)`,
    );
    return r.rows;
  });
  let repaired = 0;
  let failed = 0;
  for (const op of claimed) {
    const lease = { opId: op.op_id, lease: op.lease_token };
    const fields = { integrationId: op.integration_id, operationId: op.op_id };
    let outcome: SecretOpOutcome;
    try {
      outcome =
        op.kind === "add"
          ? await revertUnrecordedSecrets(services, op)
          : await completeSecretDeletion(services, op);
    } catch (error) {
      failed++;
      const code = error instanceof CognitoError ? `cognito_${error.code}` : "recovery_error";
      log.warn({ ...fields, code }, "Secret change recovery attempt failed");
      await attempt("secret_op_fail", fields, () => failSecretOp(caller, lease, code));
      continue;
    }
    // If this fails the lease expires and the next run decides again from Cognito's facts.
    const finished = await attempt("secret_op_finish", fields, () =>
      finishSecretOp(caller, lease, outcome, null, true),
    );
    if (finished.ok) repaired++;
    else failed++;
  }
  return { claimed: claimed.length, repaired, failed };
}

/**
 * Runs due clean-up of THIS organization: deletions of Cognito clients whose id is known
 * (0051), then unfinished client-secret changes (0053). Each item: claim (lease) -> Cognito ->
 * complete; a failure is recorded with backoff. Safe to run again at any time (something that
 * is already gone counts as done).
 */
export async function runCognitoCleanup(caller: Caller, limit = 5): Promise<CleanupSummary> {
  const services = getIntegrationServices();
  if (!services) return { status: "not_configured", deleted: 0, repaired: 0, failed: 0 };
  const clients = await cleanupClients(caller, services, limit);
  const secrets = await recoverSecretOperations(caller, services, limit);
  if (clients.claimed === 0 && secrets.claimed === 0) {
    return { status: "nothing_due", deleted: 0, repaired: 0, failed: 0 };
  }
  const failed = clients.failed + secrets.failed;
  return {
    status: failed === 0 ? "done" : "partial",
    deleted: clients.deleted,
    repaired: secrets.repaired,
    failed,
  };
}

async function cleanupClients(caller: Caller, services: IntegrationServices, limit: number) {
  const claimed = await inDb(caller, async (tx) => {
    const r = await tx.execute<{
      task_id: string;
      integration_id: string;
      cognito_client_id: string;
      lease_token: string;
    }>(
      sql`SELECT * FROM app.integration_cognito_tasks_claim(${caller.org.id}::uuid, ${limit}::integer)`,
    );
    return r.rows;
  });
  let deleted = 0;
  let failed = 0;
  for (const task of claimed) {
    const fields = { integrationId: task.integration_id, taskId: task.task_id };
    let outcome: "deleted" | "already_gone";
    try {
      outcome = await services.cognito.deleteClient(task.cognito_client_id, { signal: signal() });
    } catch (error) {
      failed++;
      const code = error instanceof CognitoError ? `cognito_${error.code}` : "cleanup_error";
      log.warn({ ...fields, code }, "Cognito clean-up attempt failed");
      await attempt("cleanup_fail", fields, () =>
        withDbContext(ctx(caller), (tx) =>
          tx.execute(
            sql`SELECT app.integration_cognito_task_fail(${caller.org.id}::uuid, ${task.task_id}::uuid,
                                                         ${task.lease_token}::uuid, ${code})`,
          ),
        ),
      );
      continue;
    }
    // If this fails the lease expires and the next run deletes again ("already_gone").
    const completed = await attempt("cleanup_complete", fields, () =>
      withDbContext(ctx(caller), (tx) =>
        tx.execute(
          sql`SELECT app.integration_cognito_task_complete(${caller.org.id}::uuid, ${task.task_id}::uuid,
                                                           ${task.lease_token}::uuid, ${outcome})`,
        ),
      ),
    );
    if (completed.ok) deleted++;
    else failed++;
  }
  return { claimed: claimed.length, deleted, failed };
}

/** "Retry clean-up" on a task that needs attention, then run it. */
export async function retryCleanupTask(caller: Caller, taskId: string): Promise<CleanupSummary> {
  if (!uuidSchema.safeParse(taskId).success) throw new NotFoundError("Clean-up task not found.");
  await inDb(caller, (tx) =>
    tx.execute(
      sql`SELECT app.integration_cognito_task_retry(${caller.org.id}::uuid, ${taskId}::uuid)`,
    ),
  );
  return runCognitoCleanup(caller);
}

/** Opened the page: run due clean-up for this organization at most once a minute. Never throws. */
export async function cleanupOnPageView(caller: Caller): Promise<void> {
  if (!getIntegrationServices() || !pageCleanupLimiter.take(caller.org.id)) return;
  await attempt("cleanup_on_page_view", {}, () => runCognitoCleanup(caller, 3));
}
