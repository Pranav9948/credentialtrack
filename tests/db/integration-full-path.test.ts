import pg from "pg";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiHandler, type HttpApiEvent } from "@/lambda/integration-api";
import { createAuthorizerHandler } from "@/lambda/integration-authorizer";
import { createProcessorHandler } from "@/lambda/integration-processor";
import { createWebhookHandler } from "@/lambda/integration-webhook";
import { createAuthorizer } from "@/server/integrations/api/authorizer";
import { createApiService } from "@/server/integrations/api/service";
import { createPgApiStore, type ApiPool } from "@/server/integrations/api/store";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { generateSigningSecret, sealSigningSecret } from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import { createPgProcessorStore, type ProcessorPool } from "@/server/integrations/processor/store";
import { createIngestService } from "@/server/integrations/webhooks/ingest";
import { signWebhook } from "@/server/integrations/webhooks/signature";
import {
  createPgIngestStore,
  ingestRoleGuard,
  type Queryable,
} from "@/server/integrations/webhooks/store";
import { captureLogs } from "@/server/log/logger";
import { INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.9: the whole path through the real Lambda entry files on real PostgreSQL:
 *
 *   signed webhook -> webhook Lambda -> stored event -> processor Lambda -> enrollment
 *   signed access token -> authorizer Lambda -> API Lambda -> the same event and enrollment
 *
 * API Gateway itself is played by `gateway()` below: it hands the authorizer's answer over, like
 * AWS documents it. KMS, DynamoDB and Cognito's signing key are local. Each part connects as its
 * own database role. Data is committed; the file holds the processor queue lock and deletes its
 * organizations afterwards.
 */
const ISSUER = "https://cognito-idp.ap-southeast-2.amazonaws.com/ap-southeast-2_TestPool1";
const RESOURCE_SERVER = "credentialtrack-api";

describe.skipIf(!hasTestDatabase)("Stage 13.9 whole path (real PostgreSQL)", () => {
  let releaseQueueLock: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  const pools: pg.Pool[] = [];
  const orgs: Org[] = [];
  const secrets = new Map<string, string>();
  const kms = new FakeKms("t139-fake-kms-key-material-0123456789abcdef");
  let sendToWebhook: ReturnType<typeof createWebhookHandler>;
  let runProcessor: ReturnType<typeof createProcessorHandler>;
  let authorize: ReturnType<typeof createAuthorizerHandler>;
  let callApi: ReturnType<typeof createApiHandler>;
  let signingKey: CryptoKey;
  let A: Org;
  let B: Org;

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    // One connection each, like the Lambdas. The roles have no login locally.
    const poolAs = (role: string) => {
      const url = new URL(TEST_DB.admin!);
      url.searchParams.set("options", `-c role=${role}`);
      const p = new pg.Pool({ connectionString: url.toString(), max: 1 });
      pools.push(p);
      return p as unknown;
    };
    const edge = new FakeEdgeStore();
    const ingest = createIngestService({
      store: createPgIngestStore(ingestRoleGuard(poolAs(INTEGRATION_ROLES.ingest) as Queryable)),
      decryptor: kms,
      edge,
    });
    sendToWebhook = createWebhookHandler(async () => ingest);
    const processor = createPgProcessorStore(poolAs(INTEGRATION_ROLES.processor) as ProcessorPool);
    const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
    runProcessor = createProcessorHandler({ getStore: async () => processor, log: silent });
    const api = createApiService({
      store: createPgApiStore(poolAs(INTEGRATION_ROLES.api) as ApiPool),
      edge,
      limits: { api_read: 1000, api_write: 1000 },
    });
    callApi = createApiHandler(async () => api);

    const pair = await generateKeyPair("RS256");
    signingKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    const check = createAuthorizer({
      issuer: ISSUER,
      resourceServer: RESOURCE_SERVER,
      keys: createLocalJWKSet({ keys: [jwk] }),
    });
    authorize = createAuthorizerHandler(() => check);
    A = await newOrg("patha");
    B = await newOrg("pathb");
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (orgs.length > 0) {
      await q("DELETE FROM organizations WHERE id = ANY($1)", [orgs.map((o) => o.id)]);
      const people = orgs.flatMap((o) => [o.owner, o.admin, o.coordinator, o.learner1, o.learner2]);
      await q("DELETE FROM users WHERE id = ANY($1)", [people]);
    }
    await admin?.end();
    await releaseQueueLock?.();
  });

  /** A committed organization whose signing secret is really sealed. No events of its own. */
  async function newOrg(label: string): Promise<Org> {
    const plaintext = generateSigningSecret();
    await q("BEGIN");
    try {
      const o = await new Session(admin).createOrg(label);
      await q("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
      const s = await sealSigningSecret(
        kms,
        { organizationId: o.id, integrationId: o.integration, secretId: o.secret },
        plaintext,
      );
      await q(
        `UPDATE integration_signing_secrets
            SET kms_key_arn = $2, encrypted_data_key = $3, iv = $4, ciphertext = $5, auth_tag = $6
          WHERE id = $1`,
        [o.secret, s.kmsKeyArn, s.encryptedDataKey, s.iv, s.ciphertext, s.authTag],
      );
      await q("COMMIT");
      orgs.push(o);
      secrets.set(o.id, plaintext);
      return o;
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  /** POST /v1/webhooks/{integrationId}. `signer`: whose secret signs (default: the right one). */
  async function webhook(to: Org, delivery: string, data: Record<string, unknown>, signer = to) {
    const raw = Buffer.from(JSON.stringify({ type: "enrollment.requested", data }));
    const r = await sendToWebhook({
      routeKey: "POST /v1/webhooks/{integrationId}",
      pathParameters: { integrationId: to.publicId },
      headers: Object.fromEntries(
        new Headers(signWebhook(secrets.get(signer.id)!, delivery, raw)).entries(),
      ),
      body: raw.toString("base64"),
      isBase64Encoded: true,
    });
    return { status: r.statusCode, body: JSON.parse(r.body) };
  }

  const token = (o: Org, scopes: string[]) =>
    new SignJWT({
      token_use: "access",
      client_id: o.clientId,
      scope: scopes.map((s) => `${RESOURCE_SERVER}/${s}`).join(" "),
    })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setSubject(o.clientId)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(signingKey);

  /** One API request the way API Gateway runs it: authorizer first, then the API Lambda. */
  async function gateway(routeKey: string, accessToken: string, event: HttpApiEvent = {}) {
    const headers = { ...event.headers, authorization: `Bearer ${accessToken}` };
    const decision = await authorize({ routeKey, headers });
    if ("errorMessage" in decision) return { status: 401, body: null };
    if (!decision.isAuthorized) return { status: 403, body: null };
    const r = await callApi({
      ...event,
      routeKey,
      headers,
      requestContext: { requestId: "req-1", authorizer: { lambda: decision.context } },
    });
    return { status: r.statusCode, body: JSON.parse(r.body) };
  }

  const READ = ["events.read", "enrollments.read"];
  /** Only this event is due, so one run of the processor takes exactly it. */
  async function process(id: string) {
    await q(
      "UPDATE inbound_events SET next_attempt_at = now() + interval '1 day' WHERE id <> $1 AND status IN ('pending','retrying')",
      [id],
    );
    await q(
      "UPDATE inbound_events SET next_attempt_at = now() - interval '10 years' WHERE id = $1",
      [id],
    );
    return runProcessor();
  }
  const enrolled = async (o: Org) =>
    (
      await q(
        "SELECT id FROM enrollments WHERE organization_id = $1 AND user_id = $2 AND cohort_id = $3",
        [o.id, o.learner2, o.cohort],
      )
    ).rows.map((r) => r.id as string);

  it("from the signed webhook to the answer of the API; the other organization sees nothing", async () => {
    const data = { cohortId: A.cohort, learnerId: A.learner2 };
    const { result, text } = await captureLogs(async () => {
      const sent = await webhook(A, "path-1", data);
      expect(sent).toMatchObject({ status: 202, body: { data: { status: "pending" } } });
      const id = sent.body.data.eventId as string;
      const mine = await token(A, READ);
      const path = { pathParameters: { eventId: id } };

      const before = await gateway("GET /v1/events/{eventId}", mine, path);
      expect(before).toMatchObject({ status: 200, body: { data: { status: "pending" } } });

      expect(await process(id)).toMatchObject({ claimed: 1, succeeded: 1 });
      const [enrollmentId, ...more] = await enrolled(A);
      expect(more).toEqual([]);

      const after = await gateway("GET /v1/events/{eventId}", mine, path);
      expect(after.body.data).toMatchObject({
        status: "succeeded",
        result: { enrollmentId, outcome: "created" },
      });
      const list = await gateway("GET /v1/enrollments", mine, {
        rawQueryString: `cohortId=${A.cohort}`,
      });
      expect(list.body.data.map((e: { enrollmentId: string }) => e.enrollmentId)).toContain(
        enrollmentId,
      );

      // The other organization: its valid token finds neither the event nor the enrollment.
      const theirs = await token(B, READ);
      expect((await gateway("GET /v1/events/{eventId}", theirs, path)).status).toBe(404);
      const other = await gateway("GET /v1/enrollments", theirs);
      expect(other.status).toBe(200);
      expect(JSON.stringify(other.body)).not.toContain(enrollmentId);

      // The same delivery again: the same event, no second enrollment.
      expect(await webhook(A, "path-1", data)).toEqual({
        status: 200,
        body: { data: { eventId: id, status: "duplicate" } },
      });
      expect(await enrolled(A)).toEqual([enrollmentId]);
      return [id, mine];
    });
    for (const hidden of [result[1], secrets.get(A.id)!, A.learner2]) {
      expect(text.includes(hidden), "a secret or a learner id is in the log").toBe(false);
    }
  });

  it("a failed event is repaired and replayed through the API: one enrollment", async () => {
    const o = await newOrg("pathr");
    const learner = (status: string) =>
      q("UPDATE memberships SET status = $3 WHERE organization_id = $1 AND user_id = $2", [
        o.id,
        o.learner2,
        status,
      ]);
    await learner("disabled");
    const sent = await webhook(o, "replay-1", { cohortId: o.cohort, learnerId: o.learner2 });
    const id = sent.body.data.eventId as string;
    expect(await process(id)).toMatchObject({ failed: 1 });
    expect(await enrolled(o)).toEqual([]);
    await learner("active");

    const replay = async (scopes: string[]) =>
      gateway("POST /v1/events/{eventId}/replay", await token(o, scopes), {
        pathParameters: { eventId: id },
        headers: { "idempotency-key": "again-1" },
      });
    expect((await replay(READ)).status).toBe(403); // a token without the replay scope
    expect((await replay(["events.replay"])).status).toBe(202);
    expect((await replay(["events.replay"])).status).toBe(202); // the same key: the stored answer
    expect(await process(id)).toMatchObject({ succeeded: 1 });
    expect(await enrolled(o)).toHaveLength(1);
    const { rows } = await q("SELECT replay_count FROM inbound_events WHERE id = $1", [id]);
    expect(rows[0].replay_count).toBe(1);
  });

  it("refuses a foreign signature, a changed token and a disabled integration", async () => {
    const o = await newOrg("pathd");
    const data = { cohortId: o.cohort, learnerId: o.learner2 };
    expect((await webhook(o, "bad-1", data, B)).status).toBe(401);

    const good = await token(o, READ);
    expect((await gateway("GET /v1/events", good)).status).toBe(200);
    const [head, , signature] = good.split(".");
    const claims = Buffer.from(JSON.stringify({ iss: ISSUER, client_id: A.clientId }));
    const forged = `${head}.${claims.toString("base64url")}.${signature}`;
    expect((await gateway("GET /v1/events", forged)).status).toBe(401);

    await q("UPDATE integrations SET status = 'disabled', disabled_at = now() WHERE id = $1", [
      o.integration,
    ]);
    expect((await webhook(o, "off-1", data)).status).toBe(401);
    // The token is still valid for minutes, but the database refuses at once.
    expect((await gateway("GET /v1/events", good)).status).toBe(403);
    expect(
      (await q("SELECT 1 FROM inbound_events WHERE organization_id = $1", [o.id])).rowCount,
    ).toBe(0);
  });
});
