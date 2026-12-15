import "server-only";
import { createHash } from "node:crypto";
import { databaseError } from "@/server/errors";
import { logger } from "@/server/log/logger";
import {
  DEFAULT_RATE_LIMITS,
  checkRateLimit,
  lookUpDelivery,
  markAcceptedBestEffort,
} from "../edge/policy";
import type { EdgeStore } from "../edge/store";
import { EnvelopeError, openSigningSecret } from "../envelope";
import { KmsError, type KmsDecryptor } from "../kms";
import { parseEvent, verifierFor, type WebhookProvider } from "./registry";
import type { HeaderReader } from "./signature";
import type { EncryptedSigningSecret, IngestStore, ResolvedIntegration } from "./store";

/**
 * Webhook ingestion (design Section 7). Order:
 *   size -> content type -> header + time-window checks -> integration (active) -> usable
 *   secrets (KMS-decrypted, cached <= 5 min) -> constant-time HMAC -> rate limit (edge) ->
 *   duplicate fast path (edge) -> JSON -> strict schema and allow-list -> PostgreSQL insert,
 *   idempotent on (integration, delivery id) -> mark the edge record accepted (best effort).
 *
 * Every authentication problem gives the same 401 `invalid_signature`. Rejected requests create
 * no row. Logs carry ids, the delivery-id HASH and codes only: never the body, headers,
 * signatures or secrets. PostgreSQL decides: an integration or secret disabled meanwhile is
 * refused by `app.ingest_record_event` even after a successful signature check.
 *
 * Edge state (Stage 13.4, edge/policy.ts) runs only AFTER the signature was verified, so
 * unauthenticated requests cannot use up an integration's limit, and an edge outage can never skip
 * an authentication step: the rate limit fails closed (503); the duplicate fast path is skipped
 * and PostgreSQL's unique key decides.
 */
export const MAX_BODY_BYTES = 64 * 1024;
export const SECRET_CACHE_MS = 5 * 60_000;
const SECRET_CACHE_MAX = 1000;
const PUBLIC_ID_PATTERN = /^int_[A-Za-z0-9]{22}$/;
/** The only provider today; the database allows no other value (integrations_provider). */
const PROVIDER: WebhookProvider = "generic_hmac_v1";

export interface IngestRequest {
  publicId: string;
  headers: HeaderReader;
  rawBody: Uint8Array;
}

export type IngestErrorCode =
  | "invalid_signature"
  | "payload_too_large"
  | "unsupported_media_type"
  | "invalid_payload"
  | "delivery_id_reused"
  | "rate_limited"
  | "temporarily_unavailable";

export type IngestResponse =
  | { status: 202 | 200; body: { data: { eventId: string; status: "pending" | "duplicate" } } }
  | {
      status: 401 | 409 | 413 | 415 | 422 | 429 | 503;
      body: { error: { code: IngestErrorCode; message: string; fields?: string[] } };
      retryAfterSeconds?: number;
    };

const MESSAGES: Record<IngestErrorCode, string> = {
  invalid_signature: "The request could not be authenticated.",
  payload_too_large: "The body is larger than 64 KB.",
  unsupported_media_type: "Send a JSON body with Content-Type: application/json.",
  invalid_payload: "The event is not valid.",
  delivery_id_reused: "This delivery id was already used for a different body.",
  rate_limited: "Too many webhooks for this integration. Please retry later.",
  temporarily_unavailable: "Please retry later.",
};

function fail(
  status: 401 | 409 | 413 | 415 | 422 | 429 | 503,
  code: IngestErrorCode,
  fields?: string[],
  retryAfterSeconds?: number,
): IngestResponse {
  const retry = retryAfterSeconds ?? (status === 503 ? 30 : undefined);
  return {
    status,
    body: { error: { code, message: MESSAGES[code], ...(fields ? { fields } : {}) } },
    ...(retry ? { retryAfterSeconds: retry } : {}),
  };
}

const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

export interface IngestDeps {
  store: IngestStore;
  decryptor: KmsDecryptor;
  /** Edge state (rate limits, duplicate fast path). Required: there is no "no limit" mode. */
  edge: EdgeStore;
  /** Webhooks per integration and minute (default 120). */
  webhookRateLimit?: number;
  now?: () => number;
  /** Per-process cache of decrypted secrets (shared across requests). */
  cache?: SecretCache;
}

/** Decrypted secrets per (organization, integration, secret id), for at most 5 minutes. */
export class SecretCache {
  private readonly entries = new Map<string, { secret: Buffer; expiresAt: number }>();
  constructor(private readonly ttlMs = SECRET_CACHE_MS) {}

  get(key: string, now: number): Buffer | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      entry.secret.fill(0);
      this.entries.delete(key);
      return undefined;
    }
    return entry.secret;
  }

  set(key: string, secret: Buffer, now: number): void {
    if (this.entries.size >= SECRET_CACHE_MAX) this.clear();
    this.entries.set(key, { secret, expiresAt: now + this.ttlMs });
  }

  clear(): void {
    for (const entry of this.entries.values()) entry.secret.fill(0);
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

type DecryptOutcome =
  { ok: true; secrets: { key: string; secret: Buffer }[] } | { ok: false; unavailable: true };

export interface IngestService {
  ingest(request: IngestRequest): Promise<IngestResponse>;
}

export function createIngestService(deps: IngestDeps): IngestService {
  const now = deps.now ?? Date.now;
  const cache = deps.cache ?? new SecretCache();
  const log = logger.child({ component: "webhook-ingest" });
  const verifier = verifierFor(PROVIDER);
  const webhookRateLimit = deps.webhookRateLimit ?? DEFAULT_RATE_LIMITS.webhook;

  async function usableSecrets(
    integration: ResolvedIntegration,
    rows: EncryptedSigningSecret[],
  ): Promise<DecryptOutcome> {
    const out: { key: string; secret: Buffer }[] = [];
    let unavailable = false;
    for (const row of rows) {
      // Defense in depth: the secret must belong to the resolved organization.
      if (row.organizationId !== integration.organizationId) continue;
      const cacheKey = `${integration.organizationId}:${integration.integrationId}:${row.secretId}`;
      const cached = cache.get(cacheKey, now());
      if (cached) {
        out.push({ key: row.secretId, secret: cached });
        continue;
      }
      try {
        const plaintext = await openSigningSecret(
          deps.decryptor,
          {
            organizationId: integration.organizationId,
            integrationId: integration.integrationId,
            secretId: row.secretId,
          },
          row,
          { signal: AbortSignal.timeout(5_000) },
        );
        const secret = Buffer.from(plaintext, "utf8");
        cache.set(cacheKey, secret, now());
        out.push({ key: row.secretId, secret });
      } catch (error) {
        const code =
          error instanceof KmsError || error instanceof EnvelopeError ? error.code : "unknown";
        if (error instanceof KmsError && (code === "throttled" || code === "unavailable")) {
          unavailable = true;
        }
        log.warn(
          { integrationId: integration.integrationId, secretId: row.secretId, code },
          "Signing secret could not be decrypted",
        );
      }
    }
    // If a secret could not be decrypted only because KMS was unreachable, a 401 would be wrong:
    // the sender should retry. (A matching secret found among the others still wins below.)
    if (out.length === 0 && unavailable) return { ok: false, unavailable: true };
    return { ok: true, secrets: out };
  }

  return {
    async ingest(request) {
      const started = now();
      const nowSeconds = Math.floor(started / 1000);
      const reject = (
        response: IngestResponse,
        reason: string,
        fields: Record<string, unknown> = {},
      ) => {
        log.info({ ...fields, status: response.status, reason }, "Webhook rejected");
        return response;
      };

      // 1. Cheap checks, before any database or KMS work.
      if (request.rawBody.byteLength > MAX_BODY_BYTES) {
        return reject(fail(413, "payload_too_large"), "too_large");
      }
      const contentType = (request.headers.get("content-type") ?? "").split(";")[0].trim();
      if (contentType.toLowerCase() !== "application/json") {
        return reject(fail(415, "unsupported_media_type"), "content_type");
      }
      if (!PUBLIC_ID_PATTERN.test(request.publicId)) {
        return reject(fail(401, "invalid_signature"), "bad_public_id");
      }
      const pre = verifier.precheck(request.headers, nowSeconds);
      if (!pre.ok) return reject(fail(401, "invalid_signature"), pre.problem);
      const deliveryHash = sha256(pre.deliveryId).slice(0, 16);

      // 2. The integration and its usable secrets (PostgreSQL decides what is active).
      let integration: ResolvedIntegration | null;
      let rows: EncryptedSigningSecret[];
      try {
        integration = await deps.store.resolveIntegration(request.publicId);
        rows = integration ? await deps.store.activeSigningSecrets(integration.integrationId) : [];
      } catch (error) {
        log.error({ code: databaseError(error)?.code ?? "unknown" }, "Ingest database unavailable");
        return fail(503, "temporarily_unavailable");
      }
      if (!integration) return reject(fail(401, "invalid_signature"), "unknown_integration");
      const ids = { integrationId: integration.integrationId, deliveryHash };
      if (rows.length === 0) return reject(fail(401, "invalid_signature"), "no_secret", ids);

      // 3. Signature (constant time, against every usable secret).
      const decrypted = await usableSecrets(integration, rows);
      if (!decrypted.ok) {
        log.error(ids, "Key service unavailable; webhook not verified");
        return fail(503, "temporarily_unavailable");
      }
      const verified = verifier.verify({
        headers: request.headers,
        rawBody: request.rawBody,
        nowSeconds,
        secrets: decrypted.secrets,
      });
      if (!verified.ok) return reject(fail(401, "invalid_signature"), verified.problem, ids);

      // 4. Rate limit per integration (edge, atomic). Fails closed when the edge is unavailable.
      const rate = await checkRateLimit(deps.edge, {
        integrationId: integration.integrationId,
        kind: "webhook",
        limit: webhookRateLimit,
        nowMs: started,
      });
      if (rate.outcome === "limited") {
        return reject(
          fail(429, "rate_limited", undefined, rate.retryAfterSeconds),
          "rate_limited",
          ids,
        );
      }
      if (rate.outcome === "unavailable" || rate.outcome === "allowed_degraded") {
        // (Webhooks are "deny" in OUTAGE_POLICY: "allowed_degraded" cannot happen here.)
        log.error({ ...ids, code: rate.code }, "Edge store unavailable; webhook refused");
        return fail(503, "temporarily_unavailable", undefined, 30);
      }

      // 5. Duplicate fast path (edge). Only an ACCEPTED record answers without PostgreSQL.
      const bodySha256 = sha256(request.rawBody);
      const delivery = {
        integrationId: integration.integrationId,
        deliveryId: verified.deliveryId,
        bodySha256,
        nowMs: started,
      };
      const seen = await lookUpDelivery(deps.edge, delivery);
      if (seen.state === "skipped") {
        log.warn(
          { ...ids, code: seen.code },
          "Edge store unavailable; duplicate fast path skipped",
        );
      } else if (seen.state === "accepted") {
        const fast = { ...ids, eventId: seen.eventId, durationMs: now() - started, edge: true };
        if (!seen.sameBody) {
          return reject(fail(409, "delivery_id_reused"), "delivery_id_reused", fast);
        }
        log.info(fast, "Webhook duplicate");
        return { status: 200, body: { data: { eventId: seen.eventId, status: "duplicate" } } };
      }

      // 6. Body: JSON, strict schema, allowed event type.
      let body: unknown;
      try {
        body = JSON.parse(Buffer.from(request.rawBody).toString("utf8"));
      } catch {
        return reject(fail(415, "unsupported_media_type"), "not_json", ids);
      }
      const event = parseEvent(PROVIDER, body, integration.allowedEventTypes);
      if (!event.ok) {
        return reject(fail(422, "invalid_payload", event.fields), event.problem, {
          ...ids,
          fields: event.fields,
        });
      }

      // 7. Record (idempotent). PostgreSQL re-checks the integration, secret and event type.
      let recorded;
      try {
        recorded = await deps.store.recordEvent({
          integrationId: integration.integrationId,
          secretId: verified.key,
          deliveryId: verified.deliveryId,
          eventType: event.eventType,
          payload: event.payload,
          payloadSha256: bodySha256,
        });
      } catch (error) {
        const db = databaseError(error);
        if (db?.code === "42501") {
          return reject(fail(401, "invalid_signature"), "inactive_at_record", ids);
        }
        if (db?.code === "23514") {
          return reject(fail(422, "invalid_payload", ["type"]), "not_allowed_at_record", ids);
        }
        log.error({ ...ids, code: db?.code ?? "unknown" }, "Ingest database unavailable");
        return fail(503, "temporarily_unavailable");
      }

      const fields = {
        ...ids,
        eventId: recorded.eventId,
        eventType: event.eventType,
        durationMs: now() - started,
      };
      if (recorded.duplicate && recorded.payloadConflict) {
        return reject(fail(409, "delivery_id_reused"), "delivery_id_reused", fields);
      }
      // 8. Let later duplicates be answered at the edge (best effort; PostgreSQL decided).
      const marked = await markAcceptedBestEffort(deps.edge, {
        ...delivery,
        eventId: recorded.eventId,
      });
      if (marked) log.warn({ ...ids, code: marked }, "Edge record not marked accepted");
      if (recorded.duplicate) {
        log.info(fields, "Webhook duplicate");
        return { status: 200, body: { data: { eventId: recorded.eventId, status: "duplicate" } } };
      }
      log.info(fields, "Webhook accepted");
      return { status: 202, body: { data: { eventId: recorded.eventId, status: "pending" } } };
    },
  };
}
