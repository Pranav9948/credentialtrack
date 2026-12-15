import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateSigningSecret, sealSigningSecret } from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { createIngestService, type IngestService } from "@/server/integrations/webhooks/ingest";
import { INGEST_ROLE } from "@/server/integrations/webhooks/local";
import { signWebhook } from "@/server/integrations/webhooks/signature";
import {
  createPgIngestStore,
  type IngestStore,
  type Queryable,
} from "@/server/integrations/webhooks/store";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.3: webhook ingestion against the real test database. Every statement of the store
 * runs AS `credentialtrack_integration_ingest` (SET LOCAL ROLE on its own pooled connection),
 * so this also proves the ingest role's EXECUTE allow-list is enough - and nothing more.
 */
describe.skipIf(!hasTestDatabase)("webhook ingestion (ingest role, real database)", () => {
  let admin: pg.Client;
  let pool: pg.Pool;
  let ingestDb: Queryable;
  let store: IngestStore;
  let service: IngestService;
  const kms = new FakeKms("t133-fake-kms-key-material-0123456789abcdef");

  const run = randomUUID().slice(0, 6);
  const U = { owner: randomUUID(), other: randomUUID() };
  const A = { id: randomUUID(), slug: `t133-${run}-a` };
  const B = { id: randomUUID(), slug: `t133-${run}-b` };
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const publicId = () => `int_${randomUUID().replace(/-/g, "").slice(0, 22)}`;

  interface Integration {
    id: string;
    org: string;
    publicId: string;
  }

  async function integration(
    org: { id: string },
    owner: string,
    events = ["ping", "enrollment.requested"],
  ) {
    const i: Integration = { id: randomUUID(), org: org.id, publicId: publicId() };
    await q(
      `INSERT INTO integrations (id, organization_id, public_id, name, acting_user_id, scopes,
                                 allowed_event_types, created_by_user_id)
       VALUES ($1, $2, $3, 'T133', $4, '{enrollments.write}', $5, $4)`,
      [i.id, org.id, i.publicId, owner, events],
    );
    return i;
  }

  async function secret(i: Integration, version: number, status = "active", retireAt?: Date) {
    const secretId = randomUUID();
    const plaintext = generateSigningSecret();
    const sealed = await sealSigningSecret(
      kms,
      { organizationId: i.org, integrationId: i.id, secretId },
      plaintext,
    );
    await q(
      `INSERT INTO integration_signing_secrets (id, organization_id, integration_id, version, status,
         kms_key_arn, encrypted_data_key, iv, ciphertext, auth_tag, retire_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        secretId,
        i.org,
        i.id,
        version,
        status,
        sealed.kmsKeyArn,
        sealed.encryptedDataKey,
        sealed.iv,
        sealed.ciphertext,
        sealed.authTag,
        retireAt ?? null,
      ],
    );
    return { secretId, plaintext };
  }

  const send = (
    i: Integration,
    secretValue: string,
    deliveryId: string,
    body: unknown = { type: "ping", data: {} },
  ) => {
    const raw = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    return service.ingest({
      publicId: i.publicId,
      headers: new Headers(signWebhook(secretValue, deliveryId, raw)),
      rawBody: raw,
    });
  };
  const events = async (i: Integration) =>
    (
      await q(
        `SELECT id, organization_id, delivery_id, event_type, payload, payload_sha256,
                signing_secret_id, status FROM inbound_events WHERE integration_id = $1
          ORDER BY received_at, id`,
        [i.id],
      )
    ).rows;

  // This file commits events that are due at once. The lock keeps test files that claim events
  // (processor_claim_events works across every organization) from taking them while this file
  // checks them. Its own step: it only waits its turn. Held until the clean-up is done.
  let releaseQueueLock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    pool = new pg.Pool({ connectionString: TEST_DB.admin, max: 6 });
    ingestDb = {
      async query(text, params) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(`SET LOCAL ROLE ${INGEST_ROLE}`);
          const result = await client.query(text, params);
          await client.query("COMMIT");
          return result as never;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      },
    };
    store = createPgIngestStore(ingestDb);
    service = createIngestService({ store, decryptor: kms, edge: new FakeEdgeStore() });

    for (const [id, label] of [
      [U.owner, "owner"],
      [U.other, "other"],
    ]) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        id,
        `t133-${run}-${label}`,
        `${label}.${run}@t133.example`,
        `T133 ${label}`,
      ]);
    }
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T133 A',$3), ($4,$5,'T133 B',$6)",
      [A.id, A.slug, U.owner, B.id, B.slug, U.other],
    );
    await q(
      "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner'), ($3,$4,'owner')",
      [A.id, U.owner, B.id, U.other],
    );
  });

  afterAll(async () => {
    await q("DELETE FROM integrations WHERE organization_id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t133-${run}-%`]);
    await pool.end();
    await admin.end();
    await releaseQueueLock?.();
  });

  it("a valid delivery is stored once, with the organization taken from the integration", async () => {
    const i = await integration(A, U.owner);
    const s = await secret(i, 1);
    const first = await send(i, s.plaintext, "dlv-1");
    expect(first.status).toBe(202);
    const rows = await events(i);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organization_id: A.id,
      delivery_id: "dlv-1",
      event_type: "ping",
      payload: {}, // the event's data; the type has its own column
      signing_secret_id: s.secretId,
      status: "pending",
    });
    expect(rows[0].payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.body).toEqual({ data: { eventId: rows[0].id, status: "pending" } });
  });

  it("duplicates: same body -> 200 with the same id; different body -> 409; still one row", async () => {
    const i = await integration(A, U.owner);
    const s = await secret(i, 1);
    const first = await send(i, s.plaintext, "dup-1");
    const eventId = (first.body as { data: { eventId: string } }).data.eventId;
    expect(await send(i, s.plaintext, "dup-1")).toEqual({
      status: 200,
      body: { data: { eventId, status: "duplicate" } },
    });
    const changed = await send(i, s.plaintext, "dup-1", '{"type":"ping","data":{}} ');
    expect(changed.status).toBe(409);
    expect(await events(i)).toHaveLength(1);
  });

  it("concurrent deliveries of the same id: exactly one row, one 202", async () => {
    const i = await integration(A, U.owner);
    const s = await secret(i, 1);
    const raw = Buffer.from('{"type":"ping","data":{}}');
    const headers = signWebhook(s.plaintext, "race-1", raw);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        service.ingest({ publicId: i.publicId, headers: new Headers(headers), rawBody: raw }),
      ),
    );
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(5);
    expect(await events(i)).toHaveLength(1);
  });

  it("edge store down (13.4): PostgreSQL alone keeps duplicates out; rate-limit outage -> 503", async () => {
    const i = await integration(A, U.owner);
    const s = await secret(i, 1);
    const edge = new FakeEdgeStore();
    edge.fail.recordDelivery = "unavailable";
    edge.fail.markAccepted = "unavailable";
    const degraded = createIngestService({ store, decryptor: kms, edge });
    const raw = Buffer.from('{"type":"ping","data":{}}');
    const headers = signWebhook(s.plaintext, "edge-down-1", raw);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        degraded.ingest({ publicId: i.publicId, headers: new Headers(headers), rawBody: raw }),
      ),
    );
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(5);
    expect(await events(i)).toHaveLength(1);

    edge.fail.hitRateLimit = "timeout";
    const refused = await degraded.ingest({
      publicId: i.publicId,
      headers: new Headers(signWebhook(s.plaintext, "edge-down-2", raw)),
      rawBody: raw,
    });
    expect(refused).toMatchObject({ status: 503, retryAfterSeconds: 30 });
    expect(await events(i)).toHaveLength(1);
  });

  it("enrollment.requested is stored as its validated data (what the processor reads)", async () => {
    const i = await integration(A, U.owner);
    const s = await secret(i, 1);
    const body = {
      type: "enrollment.requested",
      data: { cohortId: randomUUID(), learnerId: randomUUID(), externalReference: "hr-1" },
    };
    expect((await send(i, s.plaintext, "enr-1", body)).status).toBe(202);
    const [stored] = await events(i);
    expect(stored.event_type).toBe("enrollment.requested");
    expect(stored.payload).toEqual(body.data);
  });

  it("cross-tenant: organization B's integration refuses organization A's secret; no rows", async () => {
    const a = await integration(A, U.owner);
    const b = await integration(B, U.other);
    const sa = await secret(a, 1);
    await secret(b, 1);
    expect((await send(b, sa.plaintext, "x-1")).status).toBe(401);
    expect(await events(b)).toHaveLength(0);
    expect(await events(a)).toHaveLength(0);
  });

  it("cross-tenant: A's ciphertext copied into B's row cannot be decrypted", async () => {
    const a = await integration(A, U.owner);
    const b = await integration(B, U.other);
    const sa = await secret(a, 1);
    await q(
      `INSERT INTO integration_signing_secrets (id, organization_id, integration_id, version, status,
         kms_key_arn, encrypted_data_key, iv, ciphertext, auth_tag)
       SELECT $1, $2, $3, 1, 'active', kms_key_arn, encrypted_data_key, iv, ciphertext, auth_tag
         FROM integration_signing_secrets WHERE id = $4`,
      [randomUUID(), B.id, b.id, sa.secretId],
    );
    expect((await send(b, sa.plaintext, "copy-1")).status).toBe(401);
    expect(await events(b)).toHaveLength(0);
  });

  it("disabled integration, suspended organization, revoked or expired secrets are refused", async () => {
    const i = await integration(A, U.owner);
    const s = await secret(i, 1);
    await q("UPDATE integrations SET status='disabled', disabled_at=now() WHERE id=$1", [i.id]);
    expect((await send(i, s.plaintext, "d-1")).status).toBe(401);
    await q("UPDATE integrations SET status='active', disabled_at=NULL WHERE id=$1", [i.id]);

    const other = await integration(B, U.other);
    const so = await secret(other, 1);
    await q("UPDATE organizations SET status='suspended' WHERE id=$1", [B.id]);
    try {
      expect((await send(other, so.plaintext, "s-1")).status).toBe(401);
    } finally {
      await q("UPDATE organizations SET status='active' WHERE id=$1", [B.id]);
    }

    // Rotation: v1 retiring (still valid until retire_at), v2 active.
    await q(
      "UPDATE integration_signing_secrets SET status='retiring', retire_at=now() + interval '7 days' WHERE id=$1",
      [s.secretId],
    );
    const v2 = await secret(i, 2);
    expect((await send(i, s.plaintext, "r-1")).status).toBe(202);
    expect((await send(i, v2.plaintext, "r-2")).status).toBe(202);
    // Retire time passed -> refused.
    await q(
      "UPDATE integration_signing_secrets SET retire_at = now() - interval '1 second' WHERE id=$1",
      [s.secretId],
    );
    expect((await send(i, s.plaintext, "r-3")).status).toBe(401);
    // Revoked -> refused.
    await q(
      `UPDATE integration_signing_secrets SET status='revoked', revoked_at=now(), retire_at=NULL,
              kms_key_arn=NULL, encrypted_data_key=NULL, iv=NULL, ciphertext=NULL, auth_tag=NULL
        WHERE id=$1`,
      [v2.secretId],
    );
    expect((await send(i, v2.plaintext, "r-4")).status).toBe(401);
    expect((await events(i)).map((e) => e.delivery_id)).toEqual(["r-1", "r-2"]);
  });

  it("integration disabled between the signature check and the insert -> 401, no row", async () => {
    const i = await integration(A, U.owner);
    const s = await secret(i, 1);
    const racing = createIngestService({
      decryptor: kms,
      edge: new FakeEdgeStore(),
      store: {
        ...store,
        async recordEvent(input) {
          await q("UPDATE integrations SET status='disabled', disabled_at=now() WHERE id=$1", [
            i.id,
          ]);
          return store.recordEvent(input);
        },
      },
    });
    const raw = Buffer.from('{"type":"ping","data":{}}');
    const result = await racing.ingest({
      publicId: i.publicId,
      headers: new Headers(signWebhook(s.plaintext, "race-x", raw)),
      rawBody: raw,
    });
    expect(result.status).toBe(401);
    expect(await events(i)).toHaveLength(0);
  });

  it("event type not allowed or invalid payload -> 422, nothing stored", async () => {
    const i = await integration(A, U.owner, ["ping"]);
    const s = await secret(i, 1);
    const enroll = {
      type: "enrollment.requested",
      data: { cohortId: randomUUID(), learnerId: randomUUID() },
    };
    expect((await send(i, s.plaintext, "n-1", enroll)).status).toBe(422);
    expect(
      (await send(i, s.plaintext, "n-2", { type: "ping", data: { email: "x@y.example" } })).status,
    ).toBe(422);
    expect((await send(i, s.plaintext, "n-3", "not json")).status).toBe(415);
    expect(await events(i)).toHaveLength(0);
  });

  it("the ingest role can only use its functions (no direct table access)", async () => {
    await expect(
      ingestDb.query("SELECT * FROM public.inbound_events LIMIT 1"),
    ).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      ingestDb.query("SELECT * FROM public.integration_signing_secrets LIMIT 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      ingestDb.query("SELECT app.integration_create($1::uuid, 'x', '{}', '{ping}')", [A.id]),
    ).rejects.toMatchObject({ code: "42501" });
  });
});
