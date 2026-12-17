import "server-only";

/**
 * The ingest side's view of PostgreSQL (design Section 7): exactly the three functions the
 * `credentialtrack_integration_ingest` role may execute (0049). The connection given here MUST
 * belong to that role; the web app role cannot execute these functions at all.
 */
export interface Queryable {
  query<R extends Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: R[] }>;
}

export const INGEST_ROLE = "credentialtrack_integration_ingest";

/** Wraps a pool so the first query proves we are connected as the ingest role. */
export function ingestRoleGuard(db: Queryable): Queryable {
  let checked: Promise<void> | undefined;
  const check = () =>
    (checked ??= db
      .query<{ role: string }>("SELECT current_user AS role")
      .then(({ rows }) => {
        if (rows[0]?.role !== INGEST_ROLE) {
          throw new Error("The ingest connection must use the ingest database role");
        }
      })
      .catch((error: unknown) => {
        checked = undefined;
        throw error;
      }));
  return {
    async query(text, params) {
      await check();
      return db.query(text, params);
    },
  };
}

export interface ResolvedIntegration {
  integrationId: string;
  organizationId: string;
  allowedEventTypes: string[];
}

export interface EncryptedSigningSecret {
  secretId: string;
  organizationId: string;
  version: number;
  kmsKeyArn: string;
  encryptedDataKey: Buffer;
  iv: Buffer;
  ciphertext: Buffer;
  authTag: Buffer;
}

export interface RecordedEvent {
  eventId: string;
  status: string;
  duplicate: boolean;
  payloadConflict: boolean;
}

export interface IngestStore {
  /** An ACTIVE integration of an ACTIVE organization, or null. */
  resolveIntegration(publicId: string): Promise<ResolvedIntegration | null>;
  /** Usable (active / retiring in overlap) secrets, encrypted. */
  activeSigningSecrets(integrationId: string): Promise<EncryptedSigningSecret[]>;
  /** Idempotent on (integration, delivery id). */
  recordEvent(input: {
    integrationId: string;
    secretId: string;
    deliveryId: string;
    eventType: string;
    payload: Record<string, unknown>;
    payloadSha256: string;
  }): Promise<RecordedEvent>;
}

export function createPgIngestStore(db: Queryable): IngestStore {
  return {
    async resolveIntegration(publicId) {
      const { rows } = await db.query<{
        integration_id: string;
        organization_id: string;
        allowed_event_types: string[];
      }>(
        "SELECT integration_id, organization_id, allowed_event_types FROM app.ingest_resolve_integration($1)",
        [publicId],
      );
      const row = rows[0];
      return row
        ? {
            integrationId: row.integration_id,
            organizationId: row.organization_id,
            allowedEventTypes: row.allowed_event_types,
          }
        : null;
    },

    async activeSigningSecrets(integrationId) {
      const { rows } = await db.query<{
        secret_id: string;
        organization_id: string;
        version: number;
        kms_key_arn: string;
        encrypted_data_key: Buffer;
        iv: Buffer;
        ciphertext: Buffer;
        auth_tag: Buffer;
      }>("SELECT * FROM app.ingest_active_signing_secrets($1::uuid)", [integrationId]);
      return rows.map((r) => ({
        secretId: r.secret_id,
        organizationId: r.organization_id,
        version: Number(r.version),
        kmsKeyArn: r.kms_key_arn,
        encryptedDataKey: r.encrypted_data_key,
        iv: r.iv,
        ciphertext: r.ciphertext,
        authTag: r.auth_tag,
      }));
    },

    async recordEvent(input) {
      const { rows } = await db.query<{
        event_id: string;
        event_status: string;
        duplicate: boolean;
        payload_conflict: boolean;
      }>("SELECT * FROM app.ingest_record_event($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6)", [
        input.integrationId,
        input.secretId,
        input.deliveryId,
        input.eventType,
        JSON.stringify(input.payload),
        input.payloadSha256,
      ]);
      const row = rows[0];
      return {
        eventId: row.event_id,
        status: row.event_status,
        duplicate: row.duplicate,
        payloadConflict: row.payload_conflict,
      };
    },
  };
}
