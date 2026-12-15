import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  ClientConfig,
  CognitoClientAdmin,
  CreatedClient,
} from "@/server/integrations/cognito";
import { CognitoError } from "@/server/integrations/cognito";
import { FakeCognito } from "@/server/integrations/cognito-fake";
import { KmsError, type KmsDataKeyGenerator } from "@/server/integrations/kms";
import { FakeKms } from "@/server/integrations/kms-fake";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 13.2 T7: the integrations admin service against the real test database (app role) with
 * the fake KMS and Cognito adapters. Covers the full flows, every partial-failure path,
 * authorization, tenant isolation, and that no secret reaches the database metadata, the audit
 * log or the application logs.
 */

/** Delegates to the fake; can fail a method once, or run a hook after a client is created. */
class FlakyCognito implements CognitoClientAdmin {
  fail: Partial<Record<keyof CognitoClientAdmin, CognitoError>> = {};
  /** "Created, but the answer was lost": create, then throw this error. */
  loseCreateAnswer?: CognitoError;
  afterCreate?: (client: CreatedClient) => Promise<void>;
  /** Runs once, after Cognito added a client secret (before the service continues). */
  afterAddSecret?: () => Promise<void>;
  /** Runs once, after Cognito deleted a client secret (before the service continues). */
  afterDeleteSecret?: () => Promise<void>;
  /** "Done, but the answer was lost" for adding / deleting a client secret (once). */
  loseAddAnswer?: CognitoError;
  loseDeleteAnswer?: CognitoError;
  constructor(readonly inner: FakeCognito) {}

  private check(method: keyof CognitoClientAdmin) {
    const error = this.fail[method];
    if (error) {
      delete this.fail[method];
      throw error;
    }
  }
  async createClient(config: ClientConfig) {
    this.check("createClient");
    const created = await this.inner.createClient(config);
    if (this.loseCreateAnswer) {
      const error = this.loseCreateAnswer;
      this.loseCreateAnswer = undefined;
      throw error;
    }
    const hook = this.afterCreate;
    this.afterCreate = undefined;
    if (hook) await hook(created);
    return created;
  }
  async updateClient(clientId: string, config: ClientConfig) {
    this.check("updateClient");
    return this.inner.updateClient(clientId, config);
  }
  async deleteClient(clientId: string) {
    this.check("deleteClient");
    return this.inner.deleteClient(clientId);
  }
  async addClientSecret(clientId: string) {
    this.check("addClientSecret");
    const added = await this.inner.addClientSecret(clientId);
    if (this.loseAddAnswer) {
      const error = this.loseAddAnswer;
      this.loseAddAnswer = undefined;
      throw error;
    }
    const hook = this.afterAddSecret;
    this.afterAddSecret = undefined;
    if (hook) await hook();
    return added;
  }
  async deleteClientSecret(clientId: string, secretId: string) {
    this.check("deleteClientSecret");
    await this.inner.deleteClientSecret(clientId, secretId);
    if (this.loseDeleteAnswer) {
      const error = this.loseDeleteAnswer;
      this.loseDeleteAnswer = undefined;
      throw error;
    }
    const hook = this.afterDeleteSecret;
    this.afterDeleteSecret = undefined;
    if (hook) await hook();
  }
  async listClientSecrets(clientId: string) {
    this.check("listClientSecrets");
    return this.inner.listClientSecrets(clientId);
  }
}

class FlakyKms implements KmsDataKeyGenerator {
  failNext = false;
  constructor(readonly inner: FakeKms) {}
  async generateDataKey(...args: Parameters<FakeKms["generateDataKey"]>) {
    if (this.failNext) {
      this.failNext = false;
      throw new KmsError("unavailable");
    }
    return this.inner.generateDataKey(...args);
  }
}

describe.skipIf(!hasTestDatabase)("integrations admin service (app role, real database)", () => {
  let svc: typeof import("@/server/integrations/admin");
  let config: typeof import("@/server/integrations/config");
  let envelope: typeof import("@/server/integrations/envelope");
  let cognitoMod: typeof import("@/server/integrations/cognito");
  let logs: typeof import("@/server/log/logger");
  let errors: typeof import("@/server/errors");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => ({
    id: randomUUID(),
    sub: `t132-${run}-${label}`,
    email: `${label}.${run}@t132.example`,
    name: `T132 ${label}`,
  });
  const U = {
    owner: mk("owner"),
    admin: mk("admin"),
    coord: mk("coord"),
    other: mk("other"),
    admin2: mk("admin2"),
  };
  const A = { id: randomUUID(), slug: `t132-${run}-a` };
  const B = { id: randomUUID(), slug: `t132-${run}-b` };
  const caller = (user: keyof typeof U, org = A) => ({
    user: { id: U[user].id },
    org: { id: org.id },
  });

  let fake: FakeCognito;
  let cognito: FlakyCognito;
  let kmsFake: FakeKms;
  let kms: FlakyKms;

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const allAudit = async () =>
    (
      await q("SELECT action, details FROM audit_events WHERE organization_id = ANY($1)", [
        [A.id, B.id],
      ])
    ).rows as { action: string; details: Record<string, unknown> }[];
  const tasksOf = async (integrationId: string) =>
    (
      await q(
        `SELECT id, kind, state, outcome, cognito_client_id, attempts, last_error_code
           FROM integration_cognito_tasks WHERE integration_id = $1 ORDER BY created_at, id`,
        [integrationId],
      )
    ).rows;
  const input = (overrides: Record<string, unknown> = {}) => ({
    name: "HR system",
    scopes: ["members.read", "enrollments.read"],
    eventTypes: ["ping"],
    ...overrides,
  });
  /** Every secret value issued in this file; none may appear in logs, audit or metadata. */
  const issuedSecrets: string[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/integrations/admin");
    config = await import("@/server/integrations/config");
    envelope = await import("@/server/integrations/envelope");
    cognitoMod = await import("@/server/integrations/cognito");
    logs = await import("@/server/log/logger");
    errors = await import("@/server/errors");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T132 A',$3), ($4,$5,'T132 B',$6)",
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.other.id],
    );
    const add = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        org,
        user,
        role,
      ]);
    await add(A.id, U.owner.id, "owner");
    await add(A.id, U.admin.id, "admin");
    await add(A.id, U.admin2.id, "admin");
    await add(A.id, U.coord.id, "coordinator");
    await add(B.id, U.other.id, "owner");
  });

  afterAll(async () => {
    config?.setIntegrationServicesForTests(undefined);
    // Integrations first (the acting-member guard protects their memberships).
    await q("DELETE FROM integrations WHERE organization_id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t132-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  beforeEach(() => {
    fake = new FakeCognito("credentialtrack-api");
    cognito = new FlakyCognito(fake);
    kmsFake = new FakeKms("t132-fake-kms-key-material-0123456789abcdef");
    kms = new FlakyKms(kmsFake);
    config.setIntegrationServicesForTests({
      driver: "fake",
      kms,
      cognito,
      resourceServer: "credentialtrack-api",
    });
    svc.secretIssueLimiter.reset();
    svc.pageCleanupLimiter.reset();
  });

  async function newIntegration(overrides: Record<string, unknown> = {}, who = caller("admin")) {
    return (await svc.createIntegration(who, input(overrides))).id;
  }

  // ------------------------------------------------------------------ lifecycle
  describe("create, read, update", () => {
    it("creates an integration and lists it with its details", async () => {
      const id = await newIntegration();
      const list = await svc.listIntegrations(caller("owner"));
      expect(list.find((i) => i.id === id)).toMatchObject({
        name: "HR system",
        status: "active",
        actingUserId: U.admin.id,
        actingUserName: "T132 admin",
        activeApiClients: 0,
      });
      const detail = await svc.getIntegration(caller("owner"), id);
      expect(detail.integration.scopes.sort()).toEqual(["enrollments.read", "members.read"]);
      expect(detail.apiClients).toEqual([]);
      expect(detail.signingSecrets).toEqual([]);
      expect(detail.managers.map((m) => m.userId).sort()).toEqual(
        [U.owner.id, U.admin.id, U.admin2.id].sort(),
      );
    });

    it("validates input with field messages", async () => {
      const error = await svc
        .createIntegration(caller("admin"), input({ scopes: [], eventTypes: [] }))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(errors.ValidationError);
      expect((error as InstanceType<typeof errors.ValidationError>).fieldErrors?.scopes).toMatch(
        /at least one/,
      );
      await expect(
        svc.createIntegration(caller("admin"), input({ scopes: ["admin.everything"] })),
      ).rejects.toBeInstanceOf(errors.ValidationError);
      await expect(
        svc.createIntegration(caller("admin"), input({ eventTypes: ["enrollment.requested"] })),
      ).rejects.toThrow("Please check the highlighted fields.");
    });

    it("disable / enable / reassign / unknown ids", async () => {
      const id = await newIntegration();
      await svc.disableIntegration(caller("owner"), id);
      await expect(svc.disableIntegration(caller("owner"), id)).rejects.toThrow(
        "Only an active integration can be disabled",
      );
      await svc.enableIntegration(caller("owner"), id);
      await svc.reassignIntegration(caller("owner"), id, U.owner.id);
      expect((await svc.getIntegration(caller("owner"), id)).integration.actingUserId).toBe(
        U.owner.id,
      );
      await expect(svc.reassignIntegration(caller("owner"), id, U.coord.id)).rejects.toThrow(
        "The new acting member must be an active owner or admin.",
      );
      await expect(svc.getIntegration(caller("owner"), randomUUID())).rejects.toBeInstanceOf(
        errors.NotFoundError,
      );
      await expect(svc.getIntegration(caller("owner"), "not-a-uuid")).rejects.toBeInstanceOf(
        errors.NotFoundError,
      );
    });
  });

  // ------------------------------------------------------------- authorization
  describe("authorization and tenant isolation", () => {
    it("a coordinator is refused by the database, and sees nothing", async () => {
      const id = await newIntegration();
      await expect(svc.createIntegration(caller("coord"), input())).rejects.toBeInstanceOf(
        errors.ForbiddenError,
      );
      await expect(svc.disableIntegration(caller("coord"), id)).rejects.toBeInstanceOf(
        errors.ForbiddenError,
      );
      await expect(svc.issueSigningSecret(caller("coord"), id)).rejects.toBeInstanceOf(
        errors.NotFoundError,
      );
      expect(await svc.listIntegrations(caller("coord"))).toEqual([]);
    });

    it("another organization's owner cannot see or change this organization's integration", async () => {
      const id = await newIntegration();
      const { clientId } = await svc.issueApiCredential(caller("admin"), id);
      const outsider = caller("other", B);
      await expect(svc.getIntegration(outsider, id)).rejects.toBeInstanceOf(errors.NotFoundError);
      await expect(svc.issueApiCredential(outsider, id)).rejects.toBeInstanceOf(
        errors.NotFoundError,
      );
      await expect(svc.revokeApiCredential(outsider, id, clientId)).rejects.toBeInstanceOf(
        errors.NotFoundError,
      );
      await expect(svc.rotateApiCredentialSecret(outsider, id, clientId)).rejects.toBeInstanceOf(
        errors.NotFoundError,
      );
      // Using A's integration id with B as the organization: unknown in B.
      await expect(svc.disableIntegration(outsider, id)).rejects.toBeInstanceOf(
        errors.NotFoundError,
      );
      expect((await svc.listIntegrations(outsider)).some((i) => i.id === id)).toBe(false);
      // B's clean-up never touches A's tasks.
      cognito.fail.deleteClient = new CognitoError("unavailable");
      await svc.revokeApiCredential(caller("admin"), id, clientId);
      await q(
        "UPDATE integration_cognito_tasks SET next_attempt_at = now() WHERE integration_id = $1 AND state = 'open'",
        [id],
      );
      expect(await svc.runCognitoCleanup(outsider)).toMatchObject({ status: "nothing_due" });
      expect(fake.inspect(clientId)).toBeDefined();
      expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({ deleted: 1 });
      expect(fake.inspect(clientId)).toBeUndefined();
    });
  });

  // ------------------------------------------------------------ API credentials
  describe("API credentials", () => {
    it("issues a credential once: Cognito client with the scopes, PostgreSQL row, audit without secret", async () => {
      const id = await newIntegration();
      const issued = await svc.issueApiCredential(caller("admin"), id);
      issuedSecrets.push(issued.clientSecret);
      const record = fake.inspect(issued.clientId)!;
      expect(record.scopes.sort()).toEqual([
        "credentialtrack-api/enrollments.read",
        "credentialtrack-api/members.read",
      ]);
      const [task] = await tasksOf(id);
      expect(task).toMatchObject({ kind: "create", state: "done", outcome: "confirmed" });
      expect(record.name).toBe(cognitoMod.reservedClientName(task.id));
      const detail = await svc.getIntegration(caller("admin"), id);
      expect(detail.apiClients).toMatchObject([
        { cognitoClientId: issued.clientId, status: "active", clientName: record.name },
      ]);
      // Nothing secret in what the page receives.
      expect(JSON.stringify(detail)).not.toContain(issued.clientSecret);
      const status = await svc.getClientSecretStatus(caller("admin"), id, [
        issued.clientId,
        "fakeunknown",
      ]);
      expect(Object.keys(status)).toEqual([issued.clientId]);
      expect(status[issued.clientId]).toMatchObject({ status: "ok" });
      expect(JSON.stringify(status)).not.toContain(issued.clientSecret);
    });

    it("refuses an integration without API scopes, and the not-configured server", async () => {
      const id = await newIntegration({ scopes: [], eventTypes: ["ping"] });
      await expect(svc.issueApiCredential(caller("admin"), id)).rejects.toThrow(
        "Choose at least one API scope",
      );
      const id2 = await newIntegration();
      config.setIntegrationServicesForTests(null);
      await expect(svc.issueApiCredential(caller("admin"), id2)).rejects.toBeInstanceOf(
        errors.UnavailableError,
      );
      expect(await tasksOf(id2)).toEqual([]); // nothing reserved
      expect(await svc.runCognitoCleanup(caller("admin"))).toMatchObject({
        status: "not_configured",
      });
    });

    it("Cognito refuses the creation: the reservation is closed as not created", async () => {
      const id = await newIntegration();
      cognito.fail.createClient = new CognitoError("limit_exceeded");
      await expect(svc.issueApiCredential(caller("admin"), id)).rejects.toThrow(
        /No API credential was issued/,
      );
      expect(await tasksOf(id)).toMatchObject([
        { kind: "create", state: "done", outcome: "not_created", cognito_client_id: null },
      ]);
      expect((await svc.getIntegration(caller("admin"), id)).apiClients).toEqual([]);
    });

    it("no answer from Cognito: nothing usable, the reservation stays for the 13.8 worker", async () => {
      const id = await newIntegration();
      cognito.loseCreateAnswer = new CognitoError("unavailable");
      const error = await svc.issueApiCredential(caller("admin"), id).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(errors.UnavailableError);
      expect((error as Error).message).toMatch(/No API credential was issued/);
      const [task] = await tasksOf(id);
      expect(task).toMatchObject({ kind: "create", state: "open", cognito_client_id: null });
      // The orphan exists in Cognito under the reserved name (the worker finds it by name)...
      expect(await fake.findClientByName(cognitoMod.reservedClientName(task.id))).not.toBeNull();
      // ...but PostgreSQL has no client row, so it can never be used.
      expect((await svc.getIntegration(caller("admin"), id)).apiClients).toEqual([]);
    });

    it("PostgreSQL refuses the confirmation: the new Cognito client is recorded and deleted", async () => {
      const id = await newIntegration();
      // Between the Cognito creation and the confirmation, the integration is archived.
      cognito.afterCreate = async () => {
        await q("UPDATE integrations SET status='archived', archived_at=now() WHERE id=$1", [id]);
      };
      const error = await svc.issueApiCredential(caller("admin"), id).catch((e: unknown) => e);
      expect((error as Error).message).toBe(
        "Archived integrations cannot get API credentials. No API credential was issued.",
      );
      const [task] = await tasksOf(id);
      expect(task).toMatchObject({ kind: "create", state: "done", outcome: "deleted" });
      expect(fake.inspect(task.cognito_client_id)).toBeUndefined();
      expect((await svc.getIntegration(caller("admin"), id)).apiClients).toEqual([]);
    });

    it("confirmation refused and the clean-up fails: the deletion stays recorded and is retried", async () => {
      const id = await newIntegration();
      cognito.afterCreate = async () => {
        await q("UPDATE integrations SET status='archived', archived_at=now() WHERE id=$1", [id]);
      };
      cognito.fail.deleteClient = new CognitoError("throttled");
      await expect(svc.issueApiCredential(caller("admin"), id)).rejects.toThrow(
        /No API credential was issued/,
      );
      const [task] = await tasksOf(id);
      expect(task).toMatchObject({
        state: "open",
        attempts: 1,
        last_error_code: "cognito_throttled",
      });
      expect(fake.inspect(task.cognito_client_id)).toBeDefined();
      await q("UPDATE integration_cognito_tasks SET next_attempt_at = now() WHERE id = $1", [
        task.id,
      ]);
      expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({
        status: "done",
        deleted: 1,
      });
      expect(fake.inspect(task.cognito_client_id)).toBeUndefined();
      expect((await tasksOf(id))[0]).toMatchObject({ state: "done", outcome: "deleted" });
    });

    it("at most two active credentials", async () => {
      const id = await newIntegration();
      await svc.issueApiCredential(caller("admin"), id);
      await svc.issueApiCredential(caller("admin"), id);
      await expect(svc.issueApiCredential(caller("admin"), id)).rejects.toThrow(
        "Two API credentials exist already. Revoke one first.",
      );
    });

    it("rotation: add a second secret (audited, once), then finish by deleting the old one", async () => {
      const id = await newIntegration();
      const issued = await svc.issueApiCredential(caller("admin"), id);
      issuedSecrets.push(issued.clientSecret);
      const [first] = await fake.listClientSecrets(issued.clientId);
      const added = await svc.rotateApiCredentialSecret(caller("owner"), id, issued.clientId);
      issuedSecrets.push(added.clientSecret);
      expect(await fake.listClientSecrets(issued.clientId)).toHaveLength(2);
      await expect(
        svc.rotateApiCredentialSecret(caller("owner"), id, issued.clientId),
      ).rejects.toThrow("This credential already has two secrets. Finish the rotation first.");
      // Finish: delete the old secret.
      await svc.finishApiCredentialRotation(caller("owner"), id, issued.clientId, first.secretId);
      expect((await fake.listClientSecrets(issued.clientId)).map((s) => s.secretId)).toEqual([
        added.secretId,
      ]);
      await expect(
        svc.finishApiCredentialRotation(caller("owner"), id, issued.clientId, added.secretId),
      ).rejects.toThrow("there is no rotation to finish");
      const audit = (await allAudit()).filter((a) => a.action === "integration.api_secret_rotated");
      expect(audit.map((a) => a.details.phase).sort()).toEqual([
        "old_secret_deleted",
        "secret_added",
      ]);
    });

    // -------------------------------------------- durable secret operations (migration 0053)
    describe("rotation: recorded secret operations (0053)", () => {
      type OpRow = {
        id: string;
        kind: string;
        state: string;
        outcome: string | null;
        secret_id: string | null;
        known_secret_ids: string[];
        attempts: number;
        last_error_code: string | null;
        leased: boolean;
      };
      const opsOf = async (integrationId: string) =>
        (
          await q(
            `SELECT id, kind, state, outcome, secret_id, known_secret_ids, attempts,
                    last_error_code, lease_token IS NOT NULL AS leased
               FROM integration_api_secret_ops WHERE integration_id = $1 ORDER BY created_at, id`,
            [integrationId],
          )
        ).rows as OpRow[];
      const auditOf = async (integrationId: string) =>
        (
          await q(
            `SELECT action, details, actor_user_id FROM audit_events
              WHERE target_id = $1 AND action LIKE 'integration.api_secret%'
              ORDER BY created_at, id`,
            [integrationId],
          )
        ).rows as { action: string; details: Record<string, unknown>; actor_user_id: string }[];
      /** Lets the recovery runner act now: due, and any lease expired. */
      const makeDue = (integrationId: string) =>
        q(
          `UPDATE integration_api_secret_ops
              SET next_attempt_at = now(),
                  lease_expires_at = CASE WHEN lease_token IS NULL THEN NULL
                                          ELSE now() - interval '1 second' END
            WHERE integration_id = $1 AND state <> 'done'`,
          [integrationId],
        );
      const expireLease = (integrationId: string) =>
        q(
          `UPDATE integration_api_secret_ops SET lease_expires_at = now() - interval '1 second'
            WHERE integration_id = $1 AND lease_token IS NOT NULL`,
          [integrationId],
        );
      const ids = async (clientId: string) =>
        (await fake.listClientSecrets(clientId)).map((s) => s.secretId).sort();
      const valueOf = (clientId: string, secretId: string) =>
        fake.inspect(clientId)!.secrets.find((s) => s.secretId === secretId)!.value;
      const membership = (status: "active" | "disabled") =>
        q("UPDATE memberships SET status = $1 WHERE organization_id = $2 AND user_id = $3", [
          status,
          A.id,
          U.admin2.id,
        ]);

      async function setUp() {
        // Acting member = owner, so admin2's membership may be disabled during a test.
        const id = await newIntegration({}, caller("owner"));
        const issued = await svc.issueApiCredential(caller("owner"), id);
        issuedSecrets.push(issued.clientSecret);
        return { id, clientId: issued.clientId, original: await ids(issued.clientId) };
      }

      it("success: recorded before Cognito, finished with the completion audit; IDs only", async () => {
        const { id, clientId, original } = await setUp();
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        await svc.finishApiCredentialRotation(caller("admin"), id, clientId, original[0]);
        expect(await ids(clientId)).toEqual([added.secretId]);

        const ops = await opsOf(id);
        expect(ops).toMatchObject([
          {
            kind: "add",
            state: "done",
            outcome: "added",
            secret_id: added.secretId,
            leased: false,
          },
          { kind: "delete", state: "done", outcome: "deleted", secret_id: original[0] },
        ]);
        expect(ops[0].known_secret_ids).toEqual(original);
        const audit = await auditOf(id);
        expect(audit.map((a) => a.action)).toEqual([
          "integration.api_secret_rotation_started",
          "integration.api_secret_rotated",
          "integration.api_secret_deletion_requested",
          "integration.api_secret_rotated",
        ]);
        expect(audit[1].details).toMatchObject({
          phase: "secret_added",
          secretId: added.secretId,
          operationId: ops[0].id,
          recovered: false,
        });
        expect(audit[3].details).toMatchObject({
          phase: "old_secret_deleted",
          secretId: original[0],
          result: "deleted",
          recovered: false,
        });
        expect(audit.every((a) => a.actor_user_id === U.admin.id)).toBe(true);
        // No secret value in the operation rows or the audit entries.
        const stored = JSON.stringify(ops) + JSON.stringify(audit);
        for (const value of issuedSecrets) expect(stored).not.toContain(value);
        expect(await svc.getIntegration(caller("admin"), id)).toMatchObject({
          secretOperations: [],
        });
      });

      it("Cognito refuses to add: closed as reverted with its audit entry; nothing issued", async () => {
        const { id, clientId, original } = await setUp();
        cognito.fail.addClientSecret = new CognitoError("access_denied");
        await expect(svc.rotateApiCredentialSecret(caller("admin"), id, clientId)).rejects.toThrow(
          "No new secret was issued.",
        );
        expect(await ids(clientId)).toEqual(original);
        expect(await opsOf(id)).toMatchObject([
          { kind: "add", state: "done", outcome: "reverted", secret_id: null },
        ]);
        expect((await auditOf(id)).map((a) => a.action)).toEqual([
          "integration.api_secret_rotation_started",
          "integration.api_secret_rotation_reverted",
        ]);
      });

      it("uncertain add (secret created, answer lost): the runner removes the unrecorded secret", async () => {
        const { id, clientId, original } = await setUp();
        cognito.loseAddAnswer = new CognitoError("unavailable");
        const error = await svc
          .rotateApiCredentialSecret(caller("admin"), id, clientId)
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(errors.UnavailableError);
        expect((error as Error).message).toMatch(/removed automatically/);
        expect(await ids(clientId)).toHaveLength(2); // the unshown secret exists in Cognito
        const orphan = (await ids(clientId)).find((s) => !original.includes(s))!;
        const orphanValue = valueOf(clientId, orphan);
        expect(await opsOf(id)).toMatchObject([
          {
            state: "pending",
            attempts: 1,
            last_error_code: "cognito_unavailable",
            leased: false,
          },
        ]);
        // Shown on the page; further secret changes wait until it is finished.
        expect((await svc.getIntegration(caller("admin"), id)).secretOperations).toMatchObject([
          { kind: "add", state: "pending", cognitoClientId: clientId },
        ]);
        await expect(svc.rotateApiCredentialSecret(caller("admin"), id, clientId)).rejects.toThrow(
          "Another secret change for this API credential is still in progress.",
        );
        await expect(
          svc.finishApiCredentialRotation(caller("admin"), id, clientId, original[0]),
        ).rejects.toThrow("still in progress");
        // Not due yet (backoff).
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({
          status: "nothing_due",
        });
        await makeDue(id);
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({
          status: "done",
          repaired: 1,
        });
        expect(await ids(clientId)).toEqual(original);
        expect(await opsOf(id)).toMatchObject([{ state: "done", outcome: "reverted" }]);
        const audit = await auditOf(id);
        expect(audit.at(-1)).toMatchObject({
          action: "integration.api_secret_rotation_reverted",
          details: { recovered: true },
        });
        expect(JSON.stringify(audit) + JSON.stringify(await opsOf(id))).not.toContain(orphanValue);
        // Safe to run again: nothing left to do.
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({
          status: "nothing_due",
        });
        // A new rotation works again.
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
      });

      it("never deletes a recorded secret, even one missing from the operation's known list", async () => {
        const { id, clientId, original } = await setUp();
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        await svc.finishApiCredentialRotation(caller("admin"), id, clientId, original[0]);
        // An unfinished add whose known list predates the recorded secret, plus an unrecorded
        // secret in Cognito: the runner removes only the unrecorded one.
        const [{ id: apiClientId }] = (
          await q("SELECT id FROM integration_api_clients WHERE cognito_client_id = $1", [clientId])
        ).rows;
        await q(
          `INSERT INTO integration_api_secret_ops (organization_id, integration_id, api_client_id,
                  cognito_client_id, kind, known_secret_ids, attempts, next_attempt_at)
           VALUES ($1, $2, $3, $4, 'add', $5, 1, now())`,
          [A.id, id, apiClientId, clientId, original],
        );
        const stray = await fake.addClientSecret(clientId);
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({ repaired: 1 });
        expect(await ids(clientId)).toEqual([added.secretId]);
        expect(await ids(clientId)).not.toContain(stray.secretId);
      });

      it("begin refuses a stale secret list (a recorded secret is missing)", async () => {
        const { id, clientId, original } = await setUp();
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        await svc.finishApiCredentialRotation(caller("admin"), id, clientId, original[0]);
        // The recorded secret disappears outside CredentialTrack: the list no longer matches.
        const replacement = await fake.addClientSecret(clientId);
        await fake.deleteClientSecret(clientId, added.secretId);
        const before = (await opsOf(id)).length;
        await expect(
          svc.finishApiCredentialRotation(caller("admin"), id, clientId, replacement.secretId),
        ).rejects.toThrow("only one secret");
        await expect(svc.rotateApiCredentialSecret(caller("admin"), id, clientId)).rejects.toThrow(
          "The list of secrets changed in the meantime.",
        );
        expect(await opsOf(id)).toHaveLength(before);
      });

      it("uncertain delete (not done): retried by the runner, completion audit recovered", async () => {
        const { id, clientId, original } = await setUp();
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        cognito.fail.deleteClientSecret = new CognitoError("unavailable");
        await expect(
          svc.finishApiCredentialRotation(caller("admin"), id, clientId, original[0]),
        ).rejects.toThrow("retried automatically");
        expect(await ids(clientId)).toHaveLength(2);
        expect((await opsOf(id))[1]).toMatchObject({ kind: "delete", state: "pending" });
        await makeDue(id);
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({ repaired: 1 });
        expect(await ids(clientId)).toEqual([added.secretId]);
        expect((await opsOf(id))[1]).toMatchObject({ state: "done", outcome: "deleted" });
        expect((await auditOf(id)).at(-1)).toMatchObject({
          action: "integration.api_secret_rotated",
          details: { phase: "old_secret_deleted", result: "deleted", recovered: true },
        });
      });

      it("uncertain delete (done, answer lost): already deleted counts as success", async () => {
        const { id, clientId, original } = await setUp();
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        cognito.loseDeleteAnswer = new CognitoError("unavailable");
        await expect(
          svc.finishApiCredentialRotation(caller("admin"), id, clientId, original[0]),
        ).rejects.toBeInstanceOf(errors.UnavailableError);
        await makeDue(id);
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({ repaired: 1 });
        expect((await opsOf(id))[1]).toMatchObject({ state: "done", outcome: "already_gone" });
        expect((await auditOf(id)).at(-1)).toMatchObject({
          details: { result: "already_gone", recovered: true },
        });
      });

      it("Cognito already deleted the secret during the request: already_gone", async () => {
        const { id, clientId, original } = await setUp();
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        cognito.fail.deleteClientSecret = new CognitoError("not_found");
        await svc.finishApiCredentialRotation(caller("admin"), id, clientId, original[0]);
        expect((await opsOf(id))[1]).toMatchObject({ state: "done", outcome: "already_gone" });
      });

      it("Cognito refuses to delete the last secret: closed as not_deleted", async () => {
        const { id, clientId, original } = await setUp();
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        cognito.fail.deleteClientSecret = new CognitoError("last_secret");
        await expect(
          svc.finishApiCredentialRotation(caller("admin"), id, clientId, original[0]),
        ).rejects.toThrow("The last secret of a credential cannot be deleted.");
        expect((await opsOf(id))[1]).toMatchObject({ state: "done", outcome: "not_deleted" });
        expect((await auditOf(id)).at(-1)).toMatchObject({
          action: "integration.api_secret_deletion_cancelled",
          details: { reason: "last_secret" },
        });
      });

      it("deleted in Cognito but not recorded: the missing completion audit is repaired", async () => {
        const { id, clientId, original } = await setUp();
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        cognito.afterDeleteSecret = () => membership("disabled").then(() => undefined);
        try {
          await expect(
            svc.finishApiCredentialRotation(caller("admin2"), id, clientId, original[0]),
          ).rejects.toThrow("completed automatically");
          expect(await ids(clientId)).toEqual([added.secretId]);
          expect((await opsOf(id))[1]).toMatchObject({ state: "pending", leased: true });
          expect((await auditOf(id)).at(-1)?.action).toBe(
            "integration.api_secret_deletion_requested",
          );
        } finally {
          await membership("active");
        }
        // The request's lease is still held: the runner waits.
        await q(
          "UPDATE integration_api_secret_ops SET next_attempt_at = now() WHERE integration_id = $1",
          [id],
        );
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({
          status: "nothing_due",
        });
        await makeDue(id);
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({ repaired: 1 });
        expect((await opsOf(id))[1]).toMatchObject({ state: "done", outcome: "already_gone" });
        expect((await auditOf(id)).at(-1)).toMatchObject({
          action: "integration.api_secret_rotated",
          details: { phase: "old_secret_deleted", secretId: original[0], recovered: true },
        });
      });

      it("added but not recorded, compensation succeeds: deleted again, nothing returned", async () => {
        const { id, clientId, original } = await setUp();
        // The request's lease expires between the Cognito call and the record.
        cognito.afterAddSecret = () => expireLease(id).then(() => undefined);
        const { result: error, text } = await logs.captureLogs(() =>
          svc.rotateApiCredentialSecret(caller("admin"), id, clientId).catch((e: unknown) => e),
        );
        expect(error).toBeInstanceOf(errors.AppError);
        expect((error as Error).message).toMatch(/No new secret was issued\.$/);
        expect(error).not.toHaveProperty("clientSecret");
        expect(await ids(clientId)).toEqual(original);
        expect(text).not.toContain("Unrecorded client secret");
        expect((await auditOf(id)).map((a) => a.action)).not.toContain(
          "integration.api_secret_rotated",
        );
        // The operation is closed by the runner (nothing left to remove).
        await makeDue(id);
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({ repaired: 1 });
        expect(await opsOf(id)).toMatchObject([{ state: "done", outcome: "reverted" }]);
        expect(await ids(clientId)).toEqual(original);
      });

      it("added but not recorded, compensation fails too: logged alert, removed by the runner", async () => {
        const { id, clientId, original } = await setUp();
        cognito.afterAddSecret = () => membership("disabled").then(() => undefined);
        let orphanValue = "";
        try {
          const { result: error, text } = await logs.captureLogs(() =>
            svc.rotateApiCredentialSecret(caller("admin2"), id, clientId).catch((e: unknown) => e),
          );
          expect(error).toBeInstanceOf(errors.UnavailableError);
          expect((error as Error).message).toMatch(/never shown/);
          expect((error as Error).message).toMatch(/removed automatically/);
          const secrets = await ids(clientId);
          expect(secrets).toHaveLength(2);
          const orphan = secrets.find((s) => !original.includes(s))!;
          orphanValue = valueOf(clientId, orphan);
          expect(text).toContain("Unrecorded client secret left in Cognito");
          expect(text).toContain("rotation_compensation");
          expect(text).not.toContain(orphanValue);
        } finally {
          await membership("active");
        }
        await makeDue(id);
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({ repaired: 1 });
        expect(await ids(clientId)).toEqual(original);
        const audit = await auditOf(id);
        expect(audit.at(-1)).toMatchObject({
          action: "integration.api_secret_rotation_reverted",
          details: { recovered: true },
        });
        expect(JSON.stringify(audit) + JSON.stringify(await opsOf(id))).not.toContain(orphanValue);
        expect(JSON.stringify(await allAudit())).not.toContain(orphanValue);
      });

      it("the request's lease keeps the runner away until the request has finished", async () => {
        const { id, clientId } = await setUp();
        let duringRequest: unknown;
        cognito.afterAddSecret = async () => {
          await q(
            "UPDATE integration_api_secret_ops SET next_attempt_at = now() WHERE integration_id = $1",
            [id],
          );
          duringRequest = await svc.runCognitoCleanup(caller("owner"));
        };
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, clientId);
        issuedSecrets.push(added.clientSecret);
        expect(duringRequest).toMatchObject({ status: "nothing_due" });
        expect(await ids(clientId)).toContain(added.secretId);
        expect(await opsOf(id)).toMatchObject([{ state: "done", outcome: "added" }]);
      });

      it("one open operation per API client: refused by begin, backstopped by a unique index", async () => {
        const { id, clientId } = await setUp();
        cognito.loseAddAnswer = new CognitoError("unavailable");
        await expect(
          svc.rotateApiCredentialSecret(caller("admin"), id, clientId),
        ).rejects.toBeInstanceOf(errors.UnavailableError);
        const [{ id: apiClientId }] = (
          await q("SELECT id FROM integration_api_clients WHERE cognito_client_id = $1", [clientId])
        ).rows;
        await expect(
          q(
            `INSERT INTO integration_api_secret_ops (organization_id, integration_id, api_client_id,
                    cognito_client_id, kind, known_secret_ids, attempts, next_attempt_at)
             VALUES ($1, $2, $3, $4, 'add', '{x}', 1, now())`,
            [A.id, id, apiClientId, clientId],
          ),
        ).rejects.toMatchObject({ code: "23505" });
      });

      it("needs attention after 10 attempts; an Owner/Admin retries it", async () => {
        const { id, clientId, original } = await setUp();
        cognito.loseAddAnswer = new CognitoError("unavailable");
        await expect(
          svc.rotateApiCredentialSecret(caller("admin"), id, clientId),
        ).rejects.toBeInstanceOf(errors.UnavailableError);
        await q("UPDATE integration_api_secret_ops SET attempts = 9 WHERE integration_id = $1", [
          id,
        ]);
        await makeDue(id);
        cognito.fail.listClientSecrets = new CognitoError("throttled");
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({
          status: "partial",
          failed: 1,
        });
        const [op] = await opsOf(id);
        expect(op).toMatchObject({
          state: "needs_attention",
          attempts: 10,
          last_error_code: "cognito_throttled",
        });
        expect((await svc.getIntegration(caller("owner"), id)).secretOperations).toMatchObject([
          { operationId: op.id, state: "needs_attention" },
        ]);
        // Not claimed any more until retried.
        await makeDue(id);
        expect(await svc.runCognitoCleanup(caller("owner"))).toMatchObject({
          status: "nothing_due",
        });
        await expect(svc.retrySecretOperation(caller("coord"), op.id)).rejects.toBeInstanceOf(
          errors.ForbiddenError,
        );
        expect(await svc.retrySecretOperation(caller("owner"), op.id)).toMatchObject({
          status: "done",
          repaired: 1,
        });
        expect(await ids(clientId)).toEqual(original);
        await expect(svc.retrySecretOperation(caller("owner"), op.id)).rejects.toThrow(
          "Only secret changes that need attention can be retried.",
        );
        await expect(svc.retrySecretOperation(caller("owner"), "nope")).rejects.toBeInstanceOf(
          errors.NotFoundError,
        );
      });

      it("credential revoked while an operation is open: closed as client_revoked", async () => {
        const { id, clientId } = await setUp();
        cognito.loseAddAnswer = new CognitoError("unavailable");
        await expect(
          svc.rotateApiCredentialSecret(caller("admin"), id, clientId),
        ).rejects.toBeInstanceOf(errors.UnavailableError);
        const result = await svc.revokeApiCredential(caller("admin"), id, clientId);
        expect(result.cleanup).toMatchObject({ status: "done", deleted: 1 });
        expect(fake.inspect(clientId)).toBeUndefined();
        expect(await opsOf(id)).toMatchObject([
          { state: "done", outcome: "client_revoked", leased: false },
        ]);
        expect((await auditOf(id)).at(-1)).toMatchObject({
          action: "integration.api_secret_operation_closed",
          details: { reason: "client_revoked" },
        });
      });

      it("tenant isolation and roles: other organizations and coordinators cannot see or act", async () => {
        const { id, clientId } = await setUp();
        cognito.loseAddAnswer = new CognitoError("unavailable");
        await expect(
          svc.rotateApiCredentialSecret(caller("admin"), id, clientId),
        ).rejects.toBeInstanceOf(errors.UnavailableError);
        const [op] = await opsOf(id);
        await makeDue(id);
        // Organization B's owner: nothing of A's is claimed, retried or shown.
        expect(await svc.runCognitoCleanup(caller("other", B))).toMatchObject({
          status: "nothing_due",
        });
        await expect(svc.retrySecretOperation(caller("other", B), op.id)).rejects.toThrow(
          "Only secret changes that need attention can be retried.",
        );
        await expect(svc.getIntegration(caller("other", B), id)).rejects.toBeInstanceOf(
          errors.NotFoundError,
        );
        await expect(
          svc.rotateApiCredentialSecret(caller("other", B), id, clientId),
        ).rejects.toBeInstanceOf(errors.NotFoundError);
        // A coordinator of A: refused by the database.
        await expect(svc.runCognitoCleanup(caller("coord"))).rejects.toBeInstanceOf(
          errors.ForbiddenError,
        );
        expect((await opsOf(id))[0]).toMatchObject({ state: "pending", attempts: 1 });
      });
    });

    it("revoke: refused at once in PostgreSQL, Cognito client deleted; a failed deletion is retried", async () => {
      const id = await newIntegration();
      const a = await svc.issueApiCredential(caller("admin"), id);
      const b = await svc.issueApiCredential(caller("admin"), id);
      const result = await svc.revokeApiCredential(caller("admin"), id, a.clientId);
      expect(result.cleanup).toMatchObject({ status: "done", deleted: 1 });
      expect(fake.inspect(a.clientId)).toBeUndefined();

      cognito.fail.deleteClient = new CognitoError("unavailable");
      const second = await svc.revokeApiCredential(caller("admin"), id, b.clientId);
      expect(second.cleanup).toMatchObject({ status: "partial", failed: 1 });
      const detail = await svc.getIntegration(caller("admin"), id);
      expect(detail.apiClients.every((c) => c.status === "revoked")).toBe(true);
      expect(detail.cleanupTasks).toMatchObject([
        { kind: "delete", state: "open", attempts: 1, lastErrorCode: "cognito_unavailable" },
      ]);
      // Not due yet (backoff): nothing happens.
      expect(await svc.runCognitoCleanup(caller("admin"))).toMatchObject({ status: "nothing_due" });
      await q(
        "UPDATE integration_cognito_tasks SET next_attempt_at = now() WHERE integration_id = $1 AND state = 'open'",
        [id],
      );
      expect(await svc.runCognitoCleanup(caller("admin"))).toMatchObject({
        status: "done",
        deleted: 1,
      });
      expect(fake.inspect(b.clientId)).toBeUndefined();
      // Revoking again: not found (already revoked).
      await expect(svc.revokeApiCredential(caller("admin"), id, b.clientId)).rejects.toBeInstanceOf(
        errors.NotFoundError,
      );
    });

    it("a client already gone from Cognito counts as cleaned up", async () => {
      const id = await newIntegration();
      const issued = await svc.issueApiCredential(caller("admin"), id);
      await fake.deleteClient(issued.clientId);
      const result = await svc.revokeApiCredential(caller("admin"), id, issued.clientId);
      expect(result.cleanup).toMatchObject({ status: "done", deleted: 1 });
      expect((await tasksOf(id)).at(-1)).toMatchObject({
        kind: "delete",
        state: "done",
        outcome: "already_gone",
      });
    });

    it("needs attention after 10 failures; Retry re-opens and finishes it", async () => {
      const id = await newIntegration();
      const issued = await svc.issueApiCredential(caller("admin"), id);
      cognito.fail.deleteClient = new CognitoError("access_denied");
      await svc.revokeApiCredential(caller("admin"), id, issued.clientId);
      const task = (await tasksOf(id)).find((t) => t.kind === "delete")!;
      await q(
        "UPDATE integration_cognito_tasks SET state = 'needs_attention', attempts = 10 WHERE id = $1",
        [task.id],
      );
      const detail = await svc.getIntegration(caller("admin"), id);
      expect(detail.cleanupTasks).toMatchObject([{ state: "needs_attention" }]);
      expect(await svc.retryCleanupTask(caller("admin"), task.id)).toMatchObject({
        status: "done",
        deleted: 1,
      });
      expect(fake.inspect(issued.clientId)).toBeUndefined();
      await expect(svc.retryCleanupTask(caller("admin"), task.id)).rejects.toThrow(
        "Only clean-up tasks that need attention can be retried",
      );
    });
  });

  // ---------------------------------------------------------------- scope sync
  describe("changing scopes", () => {
    it("updates PostgreSQL then every active Cognito client; a sync failure is reported and retryable", async () => {
      const id = await newIntegration();
      const issued = await svc.issueApiCredential(caller("admin"), id);
      const name = fake.inspect(issued.clientId)!.name;
      const done = await svc.updateIntegration(
        caller("admin"),
        id,
        input({ scopes: ["members.read"] }),
      );
      expect(done.sync).toEqual({ status: "done", updated: 1 });
      expect(fake.inspect(issued.clientId)).toMatchObject({
        name,
        scopes: ["credentialtrack-api/members.read"],
      });

      cognito.fail.updateClient = new CognitoError("unavailable");
      const failed = await svc.updateIntegration(
        caller("admin"),
        id,
        input({ scopes: ["members.read", "certificates.read"] }),
      );
      expect(failed.sync).toEqual({ status: "failed", failed: 1, total: 1 });
      // PostgreSQL (the authority) has the new scopes already.
      expect((await svc.getIntegration(caller("admin"), id)).integration.scopes.sort()).toEqual([
        "certificates.read",
        "members.read",
      ]);
      expect(await svc.syncApiClients(caller("admin"), id)).toEqual({ status: "done", updated: 1 });
      expect(fake.inspect(issued.clientId)!.scopes.sort()).toEqual([
        "credentialtrack-api/certificates.read",
        "credentialtrack-api/members.read",
      ]);
    });

    it("cannot remove every scope while API credentials exist", async () => {
      const id = await newIntegration();
      await svc.issueApiCredential(caller("admin"), id);
      const error = await svc
        .updateIntegration(caller("admin"), id, input({ scopes: [], eventTypes: ["ping"] }))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(errors.ValidationError);
      expect((error as InstanceType<typeof errors.ValidationError>).fieldErrors?.scopes).toMatch(
        /revoke them first/,
      );
    });

    it("not configured: saved, and the sync is reported as pending", async () => {
      const id = await newIntegration();
      await svc.issueApiCredential(caller("admin"), id);
      config.setIntegrationServicesForTests(null);
      const result = await svc.updateIntegration(caller("admin"), id, input({ name: "Renamed" }));
      expect(result.sync).toEqual({ status: "not_configured", pending: 1 });
    });
  });

  // ------------------------------------------------------------ signing secrets
  describe("signing secrets", () => {
    it("issues an envelope-encrypted secret once; rotation keeps the old one for 7 days; limit two", async () => {
      const id = await newIntegration();
      const first = await svc.issueSigningSecret(caller("owner"), id);
      issuedSecrets.push(first.secret);
      expect(first.secret).toMatch(envelope.SIGNING_SECRET_PATTERN);
      expect(first.version).toBe(1);

      const row = (
        await q(
          `SELECT kms_key_arn, encrypted_data_key, iv, ciphertext, auth_tag
             FROM integration_signing_secrets WHERE id = $1`,
          [first.secretId],
        )
      ).rows[0];
      // Stored encrypted only; decrypting (test-only: the web app has no decryptor) gives it back.
      expect(Buffer.from(row.ciphertext).toString("utf8")).not.toContain(first.secret);
      const opened = await envelope.openSigningSecret(
        kmsFake,
        { organizationId: A.id, integrationId: id, secretId: first.secretId },
        {
          encryptedDataKey: row.encrypted_data_key,
          iv: row.iv,
          ciphertext: row.ciphertext,
          authTag: row.auth_tag,
        },
      );
      expect(opened).toBe(first.secret);
      expect(row.kms_key_arn).toMatch(/^arn:aws:kms:/);

      const second = await svc.issueSigningSecret(caller("owner"), id);
      issuedSecrets.push(second.secret);
      expect(second.version).toBe(2);
      const listed = (await svc.getIntegration(caller("owner"), id)).signingSecrets;
      expect(listed.map((s) => [s.version, s.status])).toEqual([
        [2, "active"],
        [1, "retiring"],
      ]);
      expect(JSON.stringify(listed)).not.toContain(first.secret);
      await expect(svc.issueSigningSecret(caller("owner"), id)).rejects.toThrow(
        "Two signing secrets exist already",
      );
      await svc.revokeSigningSecret(caller("owner"), id, first.secretId);
      const revoked = (
        await q("SELECT status, ciphertext FROM integration_signing_secrets WHERE id = $1", [
          first.secretId,
        ])
      ).rows[0];
      expect(revoked).toEqual({ status: "revoked", ciphertext: null });
    });

    it("KMS failure: nothing is stored", async () => {
      const id = await newIntegration();
      kms.failNext = true;
      await expect(svc.issueSigningSecret(caller("owner"), id)).rejects.toThrow(
        "No signing secret was created.",
      );
      expect((await svc.getIntegration(caller("owner"), id)).signingSecrets).toEqual([]);
    });

    it("issuing is rate limited per user", async () => {
      const id = await newIntegration();
      for (let i = 0; i < 10; i++) svc.secretIssueLimiter.take(U.owner.id);
      await expect(svc.issueSigningSecret(caller("owner"), id)).rejects.toBeInstanceOf(
        errors.RateLimitedError,
      );
    });
  });

  // -------------------------------------------------------------------- archive
  describe("archive", () => {
    it("revokes everything in PostgreSQL and deletes the Cognito clients", async () => {
      const id = await newIntegration();
      const a = await svc.issueApiCredential(caller("admin"), id);
      const b = await svc.issueApiCredential(caller("admin"), id);
      await svc.issueSigningSecret(caller("admin"), id);
      const cleanup = await svc.archiveIntegration(caller("owner"), id);
      expect(cleanup).toMatchObject({ status: "done", deleted: 2 });
      expect(fake.inspect(a.clientId)).toBeUndefined();
      expect(fake.inspect(b.clientId)).toBeUndefined();
      const detail = await svc.getIntegration(caller("owner"), id);
      expect(detail.integration.status).toBe("archived");
      expect(detail.apiClients.every((c) => c.status === "revoked")).toBe(true);
      expect(detail.signingSecrets.every((s) => s.status === "revoked")).toBe(true);
      await expect(svc.issueApiCredential(caller("owner"), id)).rejects.toThrow(
        "Archived integrations cannot get API credentials.",
      );
      await expect(svc.archiveIntegration(caller("owner"), id)).rejects.toThrow(
        "The integration is already archived",
      );
    });
  });

  // ----------------------------------------------------------- no secret leaks
  describe("no secrets in logs, audit or metadata", () => {
    it("a full flow with failures logs no secret values", async () => {
      const id = await newIntegration();
      const { text } = await logs.captureLogs(async () => {
        const issued = await svc.issueApiCredential(caller("admin"), id);
        issuedSecrets.push(issued.clientSecret);
        const added = await svc.rotateApiCredentialSecret(caller("admin"), id, issued.clientId);
        issuedSecrets.push(added.clientSecret);
        const signing = await svc.issueSigningSecret(caller("admin"), id);
        issuedSecrets.push(signing.secret);
        cognito.fail.deleteClient = new CognitoError("throttled");
        await svc.revokeApiCredential(caller("admin"), id, issued.clientId);
        cognito.loseCreateAnswer = new CognitoError("unavailable");
        await svc.issueApiCredential(caller("admin"), id).catch(() => undefined);
      });
      expect(text).toContain("Cognito clean-up attempt failed");
      for (const secret of issuedSecrets) expect(text).not.toContain(secret);
    });

    it("audit entries and task rows never contain issued secrets", async () => {
      expect(issuedSecrets.length).toBeGreaterThan(3);
      const audit = JSON.stringify(await allAudit());
      const tasks = JSON.stringify(
        (await q("SELECT * FROM integration_cognito_tasks WHERE organization_id = $1", [A.id]))
          .rows,
      );
      const clients = JSON.stringify(
        (await q("SELECT * FROM integration_api_clients WHERE organization_id = $1", [A.id])).rows,
      );
      for (const secret of issuedSecrets) {
        expect(audit).not.toContain(secret);
        expect(tasks).not.toContain(secret);
        expect(clients).not.toContain(secret);
      }
    });
  });
});
