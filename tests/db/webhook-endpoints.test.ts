import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAutomationHandler } from "@/lambda/automation-api";
import { createAutomationService } from "@/server/automation/service";
import { createPgAutomationStore, type AutomationPool } from "@/server/automation/store";
import type { HostResolver } from "@/server/integrations/address-check";
import { FakeCognito } from "@/server/integrations/cognito-fake";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { SIGNING_SECRET_PATTERN } from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import { matchSignature, readSignedHeaders } from "@/server/integrations/webhooks/signature";
import { TEST_DB, acquireAutomationLock, hasTestDatabase } from "./test-db";

/**
 * Stage 15.8: outgoing webhook endpoints through the web server module (app role, real
 * credentialtrack_test database, fake KMS and DNS), and the deliveries they create through the
 * Automation API (automation role): roles, tenant isolation, address checks on create and every
 * update, the one-time signing secret, rotation overlap, revocation, claim leases, duplicate and
 * late results, replays, and that no secret or payload reaches logs, audit or the read API.
 *
 * Data is COMMITTED (the server module uses its own connections) and deleted afterwards. Claims
 * work across organizations, so the file holds the automation lock and looks only at its own rows.
 */
const AUTOMATION = "credentialtrack_automation";
const CLIENT = "7automationclientid0000158";
const KMS_KEY = "webhook-endpoints-db-test-fake-kms-key-0123";
const CLAIM = "POST /automation/v1/webhook-deliveries/claim";
const RESULT = "POST /automation/v1/webhook-deliveries/{deliveryId}/result";
const NOW_S = () => Math.floor(Date.now() / 1000);

describe.skipIf(!hasTestDatabase)("outgoing webhook endpoints (Stage 15.8, real database)", () => {
  let svc: typeof import("@/server/integrations/webhook-endpoints");
  let adminSvc: typeof import("@/server/integrations/admin");
  let config: typeof import("@/server/integrations/config");
  let address: typeof import("@/server/integrations/address-check");
  let logs: typeof import("@/server/log/logger");
  let errors: typeof import("@/server/errors");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let automationPool: pg.Pool;
  let handler: ReturnType<typeof createAutomationHandler>;
  let releaseLock: (() => Promise<void>) | undefined;
  const kms = new FakeKms(KMS_KEY);

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t158-${run}-${label}`,
    email: `${label}.${run}@t158.example`,
    name: `T158 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    learner: mk("learner"),
    bOwner: mk("bowner"),
  };
  const A = { id: randomUUID(), slug: `t158-${run}-a` };
  const B = { id: randomUUID(), slug: `t158-${run}-b` };
  type Role = "owner" | "admin" | "coordinator" | "learner";
  const caller = (user: keyof typeof U, role: Role, org = A) => ({
    user: { id: U[user].id },
    org: { id: org.id },
    role,
  });
  const owner = () => caller("owner", "owner");
  const adminA = () => caller("admin", "admin");
  const bOwner = () => caller("bOwner", "owner", B);

  const INT = { hr: "", limited: "", spare: "", b: "" };
  /** Every secret issued in this file: none may appear in logs, audit, metadata or reads. */
  const issued: string[] = [];

  /** DNS for this file: hosts *.t158-public.com are public; others as listed. */
  const dnsCalls: string[] = [];
  const resolver: HostResolver = {
    async resolve4(host) {
      dnsCalls.push(host);
      if (host.endsWith(".t158-public.com")) return ["93.184.216.34"];
      if (host === "private.t158-dns.com") return ["10.20.30.40"];
      if (host === "mixed.t158-dns.com") return ["93.184.216.34", "169.254.169.254"];
      if (host === "mixed6.t158-dns.com") return ["93.184.216.34"];
      return [];
    },
    async resolve6(host) {
      if (host.endsWith(".t158-public.com")) return ["2606:4700:4700::1111"];
      if (host === "mixed6.t158-dns.com") return ["fd00:ec2::254"];
      if (host === "only6.t158-dns.com") return ["::1"];
      return [];
    },
  };
  let hostNo = 0;
  const publicUrl = () => `https://h${++hostNo}-${run}.t158-public.com/ct`;

  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const errorOf = async (p: Promise<unknown>) => p.then(() => null).catch((e: unknown) => e);

  const poolAs = (role: string) => {
    const url = new URL(TEST_DB.admin!);
    url.searchParams.set("options", `-c role=${role}`);
    const p = new pg.Pool({ connectionString: url.toString(), max: 2 });
    p.on("error", () => {});
    return p;
  };

  beforeAll(async () => {
    releaseLock = await acquireAutomationLock();
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/integrations/webhook-endpoints");
    adminSvc = await import("@/server/integrations/admin");
    config = await import("@/server/integrations/config");
    address = await import("@/server/integrations/address-check");
    logs = await import("@/server/log/logger");
    errors = await import("@/server/errors");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    automationPool = poolAs(AUTOMATION);
    const service = createAutomationService({
      store: createPgAutomationStore(automationPool as unknown as AutomationPool),
      edge: new FakeEdgeStore(),
      automationClientId: CLIENT,
      limits: { [CLAIM]: 10_000, [RESULT]: 10_000 },
      kms,
      email: null,
    });
    handler = createAutomationHandler(async () => service);

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id)
       VALUES ($1,$2,'T158 A',$3), ($4,$5,'T158 B',$6)`,
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.bOwner.id],
    );
    const add = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        org,
        user,
        role,
      ]);
    await add(A.id, U.owner.id, "owner");
    await add(A.id, U.admin.id, "admin");
    await add(A.id, U.coord.id, "coordinator");
    await add(A.id, U.learner.id, "learner");
    await add(B.id, U.bOwner.id, "owner");

    const integration = async (who: ReturnType<typeof owner>, name: string, scopes: string[]) =>
      (await adminSvc.createIntegration(who, { name, scopes, eventTypes: [] })).id;
    INT.hr = await integration(adminA(), "HR", ["enrollments.read", "certificates.read"]);
    INT.limited = await integration(adminA(), "Limited", ["enrollments.read"]);
    INT.spare = await integration(adminA(), "Spare", ["enrollments.read"]);
    INT.b = await integration(bOwner(), "B HR", ["enrollments.read", "certificates.read"]);
  });

  afterAll(async () => {
    try {
      address?.setHostResolverForTests(undefined);
      config?.setIntegrationServicesForTests(undefined);
      await q("DELETE FROM integrations WHERE organization_id = ANY($1)", [[A.id, B.id]]);
      await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
      await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t158-${run}-%`]);
    } finally {
      await automationPool?.end();
      await admin?.end();
      await client?.getDb().$client.end();
      await releaseLock?.();
    }
  });

  beforeEach(() => {
    address.setHostResolverForTests(resolver);
    config.setIntegrationServicesForTests({
      driver: "fake",
      kms,
      cognito: new FakeCognito("credentialtrack-api"),
      resourceServer: "credentialtrack-api",
    });
    adminSvc.secretIssueLimiter.reset();
  });

  // The database allows 5 endpoints per integration and 10 per organization (that limit has its
  // own test). Each test starts without endpoints: only this file's two organizations are
  // touched; secrets, events and deliveries go with their endpoints (ON DELETE CASCADE).
  afterEach(async () => {
    await q("DELETE FROM webhook_endpoints WHERE organization_id = ANY($1)", [[A.id, B.id]]);
  });

  // ------------------------------------------------------------------ API helpers
  type Claimed = {
    deliveryId: string;
    claimToken: string;
    url: string;
    headers: Record<string, string>;
    body: string;
  };
  const call = async (routeKey: string, body: unknown, path?: Record<string, string>) => {
    const result = await handler({
      routeKey,
      pathParameters: path,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      requestContext: {
        requestId: "t158",
        authorizer: {
          lambda: {
            clientId: CLIENT,
            scopes: "automation.jobs automation.webhooks",
            expiresAt: NOW_S() + 600,
          },
        },
      },
    });
    return { status: result.statusCode, body: JSON.parse(result.body) };
  };
  /** Claims due deliveries and returns only this file's (by organization in the body). */
  const claimMine = async (): Promise<Claimed[]> => {
    const r = await call(CLAIM, { limit: 10 });
    expect(r.status).toBe(200);
    return (r.body.deliveries as Claimed[]).filter((d) =>
      [A.id, B.id].includes(JSON.parse(d.body).organizationId),
    );
  };
  const result = (d: { deliveryId: string; claimToken: string }, outcome: object) =>
    call(
      RESULT,
      { claimToken: d.claimToken, durationMs: 50, ...outcome },
      { deliveryId: d.deliveryId },
    );
  const verifies = (d: Claimed, secret: string) => {
    const headers = new Map(Object.entries(d.headers));
    const signed = readSignedHeaders({ get: (n) => headers.get(n) ?? null }, NOW_S());
    if (!signed.ok) return false;
    return (
      matchSignature(
        [{ key: 1, secret: Buffer.from(secret) }],
        signed.value,
        Buffer.from(d.body),
      ) === 1
    );
  };

  async function endpointWithSecret(integrationId = INT.hr, who = adminA()) {
    const { id } = await svc.createWebhookEndpoint(who, integrationId, {
      url: publicUrl(),
      eventTypes: ["webhook.ping"],
    });
    const secret = await svc.issueEndpointSigningSecret(who, integrationId, id);
    issued.push(secret.secret);
    return { id, secret: secret.secret };
  }

  // ------------------------------------------------------------------ authorization
  describe("authorization", () => {
    it("owners and admins manage endpoints; coordinators and learners are refused by the server module", async () => {
      const { id } = await svc.createWebhookEndpoint(owner(), INT.hr, {
        url: publicUrl(),
        eventTypes: ["webhook.ping"],
      });
      expect((await svc.listWebhookEndpoints(adminA(), INT.hr)).map((e) => e.id)).toContain(id);
      for (const who of [caller("coord", "coordinator"), caller("learner", "learner")]) {
        // One call at a time (a list of started promises would leave rejections unhandled).
        for (const attempt of [
          () => svc.listWebhookEndpoints(who, INT.hr),
          () => svc.getWebhookEndpoint(who, INT.hr, id),
          () =>
            svc.createWebhookEndpoint(who, INT.hr, {
              url: publicUrl(),
              eventTypes: ["webhook.ping"],
            }),
          () =>
            svc.updateWebhookEndpoint(who, INT.hr, id, {
              url: publicUrl(),
              eventTypes: ["webhook.ping"],
            }),
          () => svc.setWebhookEndpointActive(who, INT.hr, id, false),
          () => svc.issueEndpointSigningSecret(who, INT.hr, id),
          () => svc.sendWebhookTest(who, INT.hr, id),
          () => svc.replayWebhookDelivery(who, INT.hr, id, randomUUID()),
        ]) {
          expect(await errorOf(attempt())).toBeInstanceOf(errors.ForbiddenError);
        }
      }
    });

    it("the database refuses too: a coordinator claiming to be an admin gets nothing and changes nothing", async () => {
      const { id } = await svc.createWebhookEndpoint(adminA(), INT.hr, {
        url: publicUrl(),
        eventTypes: ["webhook.ping"],
      });
      const fake = caller("coord", "admin");
      // Row security: no rows are visible to a coordinator.
      expect(await svc.listWebhookEndpoints(fake, INT.hr)).toEqual([]);
      expect(await errorOf(svc.getWebhookEndpoint(fake, INT.hr, id))).toBeInstanceOf(
        errors.NotFoundError,
      );
      // Writes go through app.webhook_endpoint_* (integration_admin_check -> 42501).
      expect(
        await errorOf(
          svc.createWebhookEndpoint(fake, INT.hr, {
            url: publicUrl(),
            eventTypes: ["webhook.ping"],
          }),
        ),
      ).toBeInstanceOf(errors.AppError);
      const { rows } = await q(
        "SELECT count(*)::int AS n FROM webhook_endpoints WHERE created_by_user_id = $1",
        [U.coord.id],
      );
      expect(rows[0].n).toBe(0);
    });
  });

  // ------------------------------------------------------------------ tenant isolation
  describe("tenant isolation", () => {
    it("another organization's owner cannot see, change, test or replay A's endpoint", async () => {
      const { id } = await endpointWithSecret();
      // One call at a time (a list of started promises would leave rejections unhandled).
      const notFound = [
        () => svc.getWebhookEndpoint(bOwner(), INT.hr, id),
        () => svc.getWebhookEndpoint(bOwner(), INT.b, id),
        () =>
          svc.updateWebhookEndpoint(bOwner(), INT.b, id, {
            url: publicUrl(),
            eventTypes: ["webhook.ping"],
          }),
        () => svc.setWebhookEndpointActive(bOwner(), INT.b, id, false),
        () => svc.issueEndpointSigningSecret(bOwner(), INT.b, id),
        () => svc.sendWebhookTest(bOwner(), INT.b, id),
        () => svc.replayWebhookDelivery(bOwner(), INT.b, id, randomUUID()),
      ];
      for (const attempt of notFound) {
        expect(await errorOf(attempt())).toBeInstanceOf(errors.NotFoundError);
      }
      expect(await svc.listWebhookEndpoints(bOwner(), INT.hr)).toEqual([]);
      // B cannot create an endpoint on A's integration either.
      expect(
        await errorOf(
          svc.createWebhookEndpoint(bOwner(), INT.hr, {
            url: publicUrl(),
            eventTypes: ["webhook.ping"],
          }),
        ),
      ).toBeInstanceOf(errors.NotFoundError);
      const { rows } = await q("SELECT status FROM webhook_endpoints WHERE id = $1", [id]);
      expect(rows[0].status).toBe("active");
    });

    it("an endpoint is not found under another integration of the same organization", async () => {
      const { id } = await endpointWithSecret();
      expect(await errorOf(svc.getWebhookEndpoint(adminA(), INT.limited, id))).toBeInstanceOf(
        errors.NotFoundError,
      );
      expect(await errorOf(svc.sendWebhookTest(adminA(), INT.limited, id))).toBeInstanceOf(
        errors.NotFoundError,
      );
    });
  });

  // ------------------------------------------------------------------ addresses
  describe("address checks", () => {
    it("stores the normalized address and checks DNS (A and AAAA) on create", async () => {
      dnsCalls.length = 0;
      const host = `Upper-${run}.T158-Public.com`;
      const { id } = await svc.createWebhookEndpoint(adminA(), INT.hr, {
        url: ` https://${host}:443/hook?x=1 `,
        eventTypes: ["webhook.ping"],
      });
      expect(dnsCalls).toEqual([host.toLowerCase()]);
      const { rows } = await q("SELECT url FROM webhook_endpoints WHERE id = $1", [id]);
      expect(rows[0].url).toBe(`https://${host.toLowerCase()}/hook?x=1`);
    });

    it.each([
      ["http://plain.t158-public.com/", /must start with https/],
      ["https://user:pw@cred.t158-public.com/", /user name or password/],
      ["https://x.t158-public.com:8443/", /port/],
      ["https://10.0.0.1/", /host name, not an IP/],
      ["https://[::1]/", /host name, not an IP/],
      ["https://svc.internal/", /reserved host names/],
      ["https://private.t158-dns.com/", /private, local or reserved/],
      ["https://mixed.t158-dns.com/", /private, local or reserved/],
      ["https://mixed6.t158-dns.com/", /private, local or reserved/],
      ["https://only6.t158-dns.com/", /private, local or reserved/],
      ["https://nowhere.t158-dns.com/", /could not be found/],
      ["not a url", /not allowed|full web address/],
    ])("refuses %s with a clear message and stores nothing", async (url, message) => {
      const before = (await svc.listWebhookEndpoints(adminA(), INT.spare)).length;
      const error = await errorOf(
        svc.createWebhookEndpoint(adminA(), INT.spare, { url, eventTypes: ["webhook.ping"] }),
      );
      expect(error).toBeInstanceOf(errors.ValidationError);
      expect((error as Error).message).toMatch(message);
      expect((error as InstanceType<typeof errors.AppError>).fieldErrors?.url).toBeDefined();
      expect((await svc.listWebhookEndpoints(adminA(), INT.spare)).length).toBe(before);
    });

    it("checks the address again on EVERY update, also when only the events change", async () => {
      const { id } = await endpointWithSecret();
      const [{ url }] = (await q("SELECT url FROM webhook_endpoints WHERE id = $1", [id])).rows;
      dnsCalls.length = 0;
      await svc.updateWebhookEndpoint(adminA(), INT.hr, id, {
        url,
        eventTypes: ["webhook.ping", "enrollment.created"],
      });
      expect(dnsCalls).toEqual([new URL(url).hostname]);

      const refused = await errorOf(
        svc.updateWebhookEndpoint(adminA(), INT.hr, id, {
          url: "https://private.t158-dns.com/new",
          eventTypes: ["webhook.ping"],
        }),
      );
      expect(refused).toBeInstanceOf(errors.ValidationError);
      const { rows } = await q("SELECT url, event_types FROM webhook_endpoints WHERE id = $1", [
        id,
      ]);
      expect(rows[0]).toEqual({ url, event_types: ["webhook.ping", "enrollment.created"] });
    });

    it("refuses events whose scope the integration lacks, with a readable message", async () => {
      const error = await errorOf(
        svc.createWebhookEndpoint(adminA(), INT.limited, {
          url: publicUrl(),
          eventTypes: ["certificate.issued"],
        }),
      );
      expect(error).toBeInstanceOf(errors.ValidationError);
      expect((error as Error).message).toBe(
        '"Certificate issued" needs the integration\'s certificates.read scope. Add the scope under Details first.',
      );
      expect(
        await errorOf(
          svc.createWebhookEndpoint(adminA(), INT.limited, { url: publicUrl(), eventTypes: [] }),
        ),
      ).toBeInstanceOf(errors.ValidationError);
      expect(
        await errorOf(
          svc.createWebhookEndpoint(adminA(), INT.limited, {
            url: publicUrl(),
            eventTypes: ["not.an.event"],
          }),
        ),
      ).toBeInstanceOf(errors.ValidationError);
    });

    it("refuses a duplicate address and a sixth endpoint per integration", async () => {
      const url = publicUrl();
      await svc.createWebhookEndpoint(adminA(), INT.limited, { url, eventTypes: ["webhook.ping"] });
      const dup = await errorOf(
        svc.createWebhookEndpoint(adminA(), INT.limited, { url, eventTypes: ["webhook.ping"] }),
      );
      expect((dup as Error).message).toBe(
        "This integration already has an endpoint with this address.",
      );
      while ((await svc.listWebhookEndpoints(adminA(), INT.limited)).length < 5) {
        await svc.createWebhookEndpoint(adminA(), INT.limited, {
          url: publicUrl(),
          eventTypes: ["webhook.ping"],
        });
      }
      const sixth = await errorOf(
        svc.createWebhookEndpoint(adminA(), INT.limited, {
          url: publicUrl(),
          eventTypes: ["webhook.ping"],
        }),
      );
      expect(sixth).toBeInstanceOf(errors.RateLimitedError);
      expect((sixth as Error).message).toMatch(/at most 5 endpoints/);
      await q("DELETE FROM webhook_endpoints WHERE integration_id = $1", [INT.limited]);
    });
  });

  // ------------------------------------------------------------------ secrets
  describe("signing secrets", () => {
    it("is random, shown once, stored only sealed and never returned again", async () => {
      const a = await endpointWithSecret();
      const b = await endpointWithSecret();
      expect(a.secret).toMatch(SIGNING_SECRET_PATTERN);
      expect(a.secret).not.toBe(b.secret);

      const detail = await svc.getWebhookEndpoint(adminA(), INT.hr, a.id);
      expect(detail.secrets).toHaveLength(1);
      expect(Object.keys(detail.secrets[0]).sort()).toEqual(
        ["createdAt", "retireAt", "revokedAt", "secretId", "status", "version"].sort(),
      );
      const reads = JSON.stringify([detail, await svc.listWebhookEndpoints(adminA(), INT.hr)]);
      const rows = JSON.stringify(
        (await q("SELECT * FROM webhook_endpoint_secrets WHERE endpoint_id = $1", [a.id])).rows,
      );
      for (const secret of [a.secret, b.secret]) {
        expect(reads).not.toContain(secret);
        expect(rows).not.toContain(secret);
        expect(rows).not.toContain(secret.slice(6));
      }
      // The app role cannot read the sealed material at all.
      const app = new pg.Client({ connectionString: TEST_DB.app });
      await app.connect();
      try {
        await expect(
          app.query("SELECT ciphertext FROM webhook_endpoint_secrets LIMIT 1"),
        ).rejects.toThrow();
      } finally {
        await app.end();
      }
    });

    it("rotation: both secrets sign for the overlap; a third is refused; revoked and expired secrets never sign", async () => {
      const { id, secret: first } = await endpointWithSecret();
      const second = await svc.issueEndpointSigningSecret(adminA(), INT.hr, id);
      issued.push(second.secret);
      expect(second).toMatchObject({ version: 2, rotated: true });
      const third = await errorOf(svc.issueEndpointSigningSecret(adminA(), INT.hr, id));
      expect(third).toBeInstanceOf(errors.RuleViolationError);
      expect((third as Error).message).toMatch(/Two signing secrets exist already/);

      const states = (await svc.getWebhookEndpoint(adminA(), INT.hr, id)).secrets.map(
        (s) => s.status,
      );
      expect(states).toEqual(["active", "retiring"]);

      // Overlap: one request, two signatures, each secret verifies it.
      await svc.sendWebhookTest(adminA(), INT.hr, id);
      let [d] = (await claimMine()).filter((x) => JSON.parse(x.body).data.endpointId === id);
      expect(d.headers["x-ct-signature"].split(",")).toHaveLength(2);
      expect(verifies(d, first)).toBe(true);
      expect(verifies(d, second.secret)).toBe(true);
      expect((await result(d, { httpStatus: 204 })).body).toEqual({ status: "succeeded" });

      // The retiring secret's overlap ended: it no longer signs.
      await q(
        `UPDATE webhook_endpoint_secrets SET retire_at = now() - interval '1 second'
          WHERE endpoint_id = $1 AND status = 'retiring'`,
        [id],
      );
      await svc.sendWebhookTest(adminA(), INT.hr, id);
      [d] = (await claimMine()).filter((x) => JSON.parse(x.body).data.endpointId === id);
      expect(d.headers["x-ct-signature"].split(",")).toHaveLength(1);
      expect(verifies(d, first)).toBe(false);
      expect(verifies(d, second.secret)).toBe(true);
      await result(d, { httpStatus: 204 });

      // Revoke the retiring one now and rotate again; then revoke the active one: nothing signs.
      const list = (await svc.getWebhookEndpoint(adminA(), INT.hr, id)).secrets;
      const retiring = list.find((s) => s.status === "retiring")!;
      await svc.revokeEndpointSigningSecret(adminA(), INT.hr, id, retiring.secretId);
      const material = await q(
        "SELECT ciphertext, encrypted_data_key FROM webhook_endpoint_secrets WHERE id = $1",
        [retiring.secretId],
      );
      expect(material.rows[0]).toEqual({ ciphertext: null, encrypted_data_key: null });
      const active = list.find((s) => s.status === "active")!;
      await svc.revokeEndpointSigningSecret(adminA(), INT.hr, id, active.secretId);
      const noSecret = await errorOf(svc.sendWebhookTest(adminA(), INT.hr, id));
      expect((noSecret as Error).message).toBe("Create a signing secret first.");
      expect(
        await errorOf(svc.revokeEndpointSigningSecret(adminA(), INT.hr, id, active.secretId)),
      ).toBeInstanceOf(errors.NotFoundError);
    });

    it("a revoked secret stops signing deliveries that are already queued", async () => {
      const { id, secret } = await endpointWithSecret();
      await svc.sendWebhookTest(adminA(), INT.hr, id);
      const [s] = (await svc.getWebhookEndpoint(adminA(), INT.hr, id)).secrets;
      await svc.revokeEndpointSigningSecret(adminA(), INT.hr, id, s.secretId);
      const mine = (await claimMine()).filter((x) => JSON.parse(x.body).data.endpointId === id);
      expect(mine).toEqual([]);
      void secret;
    });

    it("KMS failure: nothing is stored and the message is plain", async () => {
      const { id } = await svc.createWebhookEndpoint(adminA(), INT.hr, {
        url: publicUrl(),
        eventTypes: ["webhook.ping"],
      });
      config.setIntegrationServicesForTests({
        driver: "fake",
        kms: {
          generateDataKey: async () => {
            const { KmsError } = await import("@/server/integrations/kms");
            throw new KmsError("unavailable");
          },
        },
        cognito: new FakeCognito("credentialtrack-api"),
        resourceServer: "credentialtrack-api",
      });
      const error = await errorOf(svc.issueEndpointSigningSecret(adminA(), INT.hr, id));
      expect(error).toBeInstanceOf(errors.UnavailableError);
      expect((error as Error).message).toBe(
        "The key service is not available right now. No signing secret was created.",
      );
      expect((await svc.getWebhookEndpoint(adminA(), INT.hr, id)).secrets).toEqual([]);
    });
  });

  // ------------------------------------------------------------------ deliveries
  describe("deliveries: claims, results, replays", () => {
    it("a delivery is claimed once; duplicate, foreign and late results are refused", async () => {
      const { id } = await endpointWithSecret();
      await svc.sendWebhookTest(adminA(), INT.hr, id);
      const ofEndpoint = (list: Claimed[]) =>
        list.filter((x) => JSON.parse(x.body).data.endpointId === id);
      const [first, second] = await Promise.all([claimMine(), claimMine()]);
      const claims = [...ofEndpoint(first), ...ofEndpoint(second)];
      expect(claims).toHaveLength(1);
      expect(ofEndpoint(await claimMine())).toEqual([]);
      const d = claims[0];

      expect((await result({ ...d, claimToken: randomUUID() }, { httpStatus: 204 })).status).toBe(
        409,
      );
      // Late (0060 decision B3: the claim token decides). The lease runs out and another claim
      // takes the delivery over with a NEW token; from then on the old token's report is refused.
      await q(
        "UPDATE webhook_deliveries SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
        [d.deliveryId],
      );
      const again = ofEndpoint(await claimMine());
      expect(again).toHaveLength(1);
      expect(again[0].deliveryId).toBe(d.deliveryId);
      expect(again[0].headers["x-ct-delivery-id"]).toBe(d.deliveryId);
      expect(again[0].claimToken).not.toBe(d.claimToken);
      expect(await result(d, { httpStatus: 204 })).toMatchObject({
        status: 409,
        body: { error: { code: "claim_lost" } },
      });
      expect((await result(again[0], { httpStatus: 204 })).body).toEqual({ status: "succeeded" });
      expect((await result(again[0], { httpStatus: 204 })).status).toBe(409);

      const log = (await svc.getWebhookEndpoint(adminA(), INT.hr, id)).deliveries;
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({
        id: d.deliveryId,
        status: "succeeded",
        eventType: "webhook.ping",
      });
    });

    it("replay: only a failed delivery of this endpoint, by an owner or admin, same delivery id", async () => {
      const { id } = await endpointWithSecret();
      const other = await endpointWithSecret();
      await svc.sendWebhookTest(adminA(), INT.hr, id);
      const [d] = (await claimMine()).filter((x) => JSON.parse(x.body).data.endpointId === id);
      expect((await result(d, { httpStatus: 302 })).body).toMatchObject({ status: "failed" });

      expect(
        await errorOf(
          svc.replayWebhookDelivery(caller("coord", "coordinator"), INT.hr, id, d.deliveryId),
        ),
      ).toBeInstanceOf(errors.ForbiddenError);
      expect(
        await errorOf(
          svc.replayWebhookDelivery(caller("coord", "admin"), INT.hr, id, d.deliveryId),
        ),
      ).toBeInstanceOf(errors.NotFoundError);
      expect(
        await errorOf(svc.replayWebhookDelivery(bOwner(), INT.b, id, d.deliveryId)),
      ).toBeInstanceOf(errors.NotFoundError);
      expect(
        await errorOf(svc.replayWebhookDelivery(adminA(), INT.hr, other.id, d.deliveryId)),
      ).toBeInstanceOf(errors.NotFoundError);

      await svc.replayWebhookDelivery(owner(), INT.hr, id, d.deliveryId);
      const [again] = (await claimMine()).filter((x) => JSON.parse(x.body).data.endpointId === id);
      expect(again.deliveryId).toBe(d.deliveryId);
      expect(again.body).toBe(d.body);
      await result(again, { httpStatus: 200 });
      const notFailed = await errorOf(svc.replayWebhookDelivery(owner(), INT.hr, id, d.deliveryId));
      expect((notFailed as Error).message).toBe("Only failed deliveries can be sent again.");
      const { rows } = await q("SELECT replay_count FROM webhook_deliveries WHERE id = $1", [
        d.deliveryId,
      ]);
      expect(rows[0].replay_count).toBe(1);
    });

    it("changing the address cancels waiting deliveries; disabling holds them", async () => {
      const { id } = await endpointWithSecret();
      await svc.sendWebhookTest(adminA(), INT.hr, id);
      await svc.setWebhookEndpointActive(adminA(), INT.hr, id, false);
      expect((await claimMine()).filter((x) => JSON.parse(x.body).data.endpointId === id)).toEqual(
        [],
      );
      await svc.setWebhookEndpointActive(adminA(), INT.hr, id, true);
      const { urlChanged } = await svc.updateWebhookEndpoint(adminA(), INT.hr, id, {
        url: publicUrl(),
        eventTypes: ["webhook.ping"],
      });
      expect(urlChanged).toBe(true);
      const [log] = (await svc.getWebhookEndpoint(adminA(), INT.hr, id)).deliveries;
      expect(log).toMatchObject({ status: "failed", lastErrorCode: "endpoint_changed" });
    });

    it("test messages are limited to 5 per hour per endpoint", async () => {
      const { id } = await endpointWithSecret();
      for (let i = 0; i < 5; i++) await svc.sendWebhookTest(adminA(), INT.hr, id);
      const sixth = await errorOf(svc.sendWebhookTest(adminA(), INT.hr, id));
      expect(sixth).toBeInstanceOf(errors.RateLimitedError);
      expect((sixth as Error).message).toMatch(/At most 5 tests per hour/);
      await q(
        `UPDATE webhook_deliveries SET status = 'failed', completed_at = now(), last_error_code = 'expired'
          WHERE endpoint_id = $1 AND status = 'pending'`,
        [id],
      );
    });

    it("the delivery log holds status and codes only, never the payload", async () => {
      const { id } = await endpointWithSecret();
      await svc.sendWebhookTest(adminA(), INT.hr, id);
      const { deliveries } = await svc.getWebhookEndpoint(adminA(), INT.hr, id);
      expect(Object.keys(deliveries[0]).sort()).toEqual(
        [
          "attempts",
          "completedAt",
          "createdAt",
          "eventType",
          "id",
          "lastErrorCode",
          "lastHttpStatus",
          "maxAttempts",
          "nextAttemptAt",
          "replayCount",
          "status",
        ].sort(),
      );
      expect(JSON.stringify(deliveries)).not.toContain(id); // the ping's data is { endpointId }
      await q(
        `UPDATE webhook_deliveries SET status = 'failed', completed_at = now(), last_error_code = 'expired'
          WHERE endpoint_id = $1 AND status = 'pending'`,
        [id],
      );
    });
  });

  // ------------------------------------------------------------------ leaks
  describe("no secrets or addresses in logs and audit", () => {
    it("a full flow with failures logs no secret, address or payload", async () => {
      const urls: string[] = [];
      const { text } = await logs.captureLogs(async () => {
        const { id, secret } = await endpointWithSecret();
        urls.push((await q("SELECT url FROM webhook_endpoints WHERE id = $1", [id])).rows[0].url);
        const rotated = await svc.issueEndpointSigningSecret(adminA(), INT.hr, id);
        issued.push(rotated.secret);
        void secret;
        config.setIntegrationServicesForTests({
          driver: "fake",
          kms: {
            generateDataKey: async () => {
              const { KmsError } = await import("@/server/integrations/kms");
              throw new KmsError("unavailable");
            },
          },
          cognito: new FakeCognito("credentialtrack-api"),
          resourceServer: "credentialtrack-api",
        });
        const other = await svc.createWebhookEndpoint(adminA(), INT.spare, {
          url: publicUrl(),
          eventTypes: ["webhook.ping"],
        });
        await svc.issueEndpointSigningSecret(adminA(), INT.spare, other.id).catch(() => undefined);
        await svc
          .createWebhookEndpoint(adminA(), INT.spare, {
            url: "https://private.t158-dns.com/token-abc123",
            eventTypes: ["webhook.ping"],
          })
          .catch(() => undefined);
      });
      expect(text).toContain("Webhook signing secret could not be sealed");
      for (const secret of issued) expect(text).not.toContain(secret);
      for (const url of urls) expect(text).not.toContain(url);
      expect(text).not.toContain("token-abc123");
      expect(text).not.toContain("t158-public.com");
    });

    it("audit entries hold ids and event names only (no secret, no address)", async () => {
      expect(issued.length).toBeGreaterThan(5);
      const audit = JSON.stringify(
        (
          await q("SELECT action, details FROM audit_events WHERE organization_id = ANY($1)", [
            [A.id, B.id],
          ])
        ).rows,
      );
      expect(audit).toContain("webhook.endpoint_created");
      expect(audit).toContain("webhook.signing_secret_rotated");
      for (const secret of issued) expect(audit).not.toContain(secret);
      expect(audit).not.toContain("t158-public.com");
    });
  });
});
