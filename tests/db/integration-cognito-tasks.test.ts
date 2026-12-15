import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import {
  APP_ROLE,
  INTEGRATION_ROLES,
  inTransaction,
  Session,
  type Org,
} from "./integration-fixture";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 13.2 Gate 1 (drizzle/0051): durable Cognito clean-up tasks and signing-secret metadata.
 * Everything runs as the web app role (credentialtrack_app) with an Owner/Admin context, inside
 * rolled-back transactions - except the concurrency test, which needs committed rows.
 */
const W = APP_ROLE;
const web = (o: Org) => ({ userId: o.admin, orgId: o.id });

const sql = {
  list: "SELECT * FROM app.integration_signing_secret_list($1, $2)",
  reserve: "SELECT app.integration_api_client_reserve($1, $2) AS t",
  confirm: "SELECT app.integration_api_client_confirm($1, $2, $3, $4) AS id",
  abandon: "SELECT app.integration_api_client_abandon($1, $2, $3, $4)",
  revoke: "SELECT app.integration_api_client_revoke($1, $2, $3)",
  claim: "SELECT * FROM app.integration_cognito_tasks_claim($1, $2)",
  complete: "SELECT app.integration_cognito_task_complete($1, $2, $3, $4)",
  fail: "SELECT app.integration_cognito_task_fail($1, $2, $3, $4) AS state",
  tasks: "SELECT * FROM app.integration_cognito_task_list($1, $2)",
  retry: "SELECT app.integration_cognito_task_retry($1, $2)",
};

const task = async (s: Session, id: string) =>
  (await s.q("SELECT * FROM integration_cognito_tasks WHERE id = $1", [id])).rows[0];

describe.skipIf(!hasTestDatabase)("0051 signing-secret metadata", () => {
  it("returns only id, version, status and dates - never key material", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const { rows, fields } = await s.as(W, sql.list, [a.id, a.integration], web(a));
      expect(fields.map((f) => f.name)).toEqual([
        "secret_id",
        "version",
        "status",
        "created_at",
        "retire_at",
        "revoked_at",
      ]);
      expect(rows).toEqual([
        expect.objectContaining({
          secret_id: a.secret,
          version: 1,
          status: "active",
          retire_at: null,
          revoked_at: null,
        }),
      ]);
    });
  });

  it("is refused for non-admins, other organizations and other organizations' integrations", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const b = await s.createOrg("b");
      const coordinator = { userId: a.coordinator, orgId: a.id };
      expect((await s.refused(W, sql.list, [a.id, a.integration], coordinator)).code).toBe("42501");
      // A's admin naming organization B (context is A).
      expect((await s.refused(W, sql.list, [b.id, b.integration], web(a))).code).toBe("42501");
      // A's own organization, B's integration id.
      expect(await s.refused(W, sql.list, [a.id, b.integration], web(a))).toEqual({
        code: "P0002",
        message: "Integration not found",
      });
      // The integration roles cannot call it.
      for (const role of Object.values(INTEGRATION_ROLES)) {
        expect((await s.refused(role, sql.list, [a.id, a.integration])).code).toBe("42501");
      }
    });
  });
});

describe.skipIf(!hasTestDatabase)("0051 reserve -> confirm / abandon", () => {
  it("confirm saves the client, closes the reservation and audits; reservations count to the limit", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a"); // already has one active API client
      const t = (await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t;
      expect(await task(s, t)).toMatchObject({
        kind: "create",
        state: "open",
        cognito_client_id: null,
        created_by_user_id: a.admin,
      });
      // 1 active + 1 open reservation = the limit of two.
      expect(await s.refused(W, sql.reserve, [a.id, a.integration], web(a))).toEqual({
        code: "23514",
        message: "Two API clients exist already: revoke one first",
      });
      const id = (await s.as(W, sql.confirm, [a.id, a.integration, t, "newclient1"], web(a)))
        .rows[0].id;
      expect(await task(s, t)).toMatchObject({
        state: "done",
        outcome: "confirmed",
        cognito_client_id: "newclient1",
      });
      const row = await s.q(
        "SELECT status, created_by_user_id FROM integration_api_clients WHERE id=$1",
        [id],
      );
      expect(row.rows[0]).toEqual({ status: "active", created_by_user_id: a.admin });
      const audit = await s.q(
        "SELECT details FROM audit_events WHERE organization_id=$1 AND action='integration.api_client_created'",
        [a.id],
      );
      expect(audit.rows).toEqual([{ details: { apiClientId: id } }]);
      // Confirming twice is refused.
      expect(
        (await s.refused(W, sql.confirm, [a.id, a.integration, t, "newclient2"], web(a))).message,
      ).toBe("The credential reservation has expired");
    });
  });

  it("an expired reservation cannot be confirmed and no longer counts to the limit", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const t = (await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t;
      await s.q(
        "UPDATE integration_cognito_tasks SET reserve_expires_at = now() - interval '1 second' WHERE id=$1",
        [t],
      );
      expect(await s.refused(W, sql.confirm, [a.id, a.integration, t, "late1"], web(a))).toEqual({
        code: "23514",
        message: "The credential reservation has expired",
      });
      expect(
        (await s.q("SELECT 1 FROM integration_api_clients WHERE cognito_client_id='late1'")).rows,
      ).toEqual([]);
      // The expired reservation is not counted: a new one is possible.
      expect((await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t).toBeTruthy();
    });
  });

  it("abandon: without id -> not_created; with id -> deletion of that client; idempotent", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      await s.as(W, sql.revoke, [a.id, a.integration, a.clientId], web(a)); // free both slots
      const t1 = (await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t;
      const t2 = (await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t;

      await s.as(W, sql.abandon, [a.id, a.integration, t1, null], web(a));
      expect(await task(s, t1)).toMatchObject({ state: "done", outcome: "not_created" });

      await s.as(W, sql.abandon, [a.id, a.integration, t2, "orphan2"], web(a));
      expect(await task(s, t2)).toMatchObject({ state: "open", cognito_client_id: "orphan2" });
      // Abandoning again changes nothing; a closed reservation cannot be confirmed.
      await s.as(W, sql.abandon, [a.id, a.integration, t2, null], web(a));
      await s.as(W, sql.abandon, [a.id, a.integration, t1, "other"], web(a));
      expect(await task(s, t2)).toMatchObject({ state: "open", cognito_client_id: "orphan2" });
      expect(await task(s, t1)).toMatchObject({ state: "done", cognito_client_id: null });
      expect(
        (await s.refused(W, sql.confirm, [a.id, a.integration, t2, "orphan2"], web(a))).message,
      ).toBe("The credential reservation has expired");
    });
  });

  it("abandon never schedules the deletion of a client that is in use", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const t = (await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t;
      expect(await s.refused(W, sql.abandon, [a.id, a.integration, t, a.clientId], web(a))).toEqual(
        { code: "23514", message: "That API client is in use" },
      );
      expect(await task(s, t)).toMatchObject({ state: "open", cognito_client_id: null });
    });
  });

  it("archived integrations cannot reserve; non-admins and other organizations are refused", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const b = await s.createOrg("b");
      expect(
        (
          await s.refused(W, sql.reserve, [a.id, a.integration], {
            userId: a.coordinator,
            orgId: a.id,
          })
        ).code,
      ).toBe("42501");
      expect((await s.refused(W, sql.reserve, [b.id, b.integration], web(a))).code).toBe("42501");
      expect((await s.refused(W, sql.reserve, [a.id, b.integration], web(a))).code).toBe("P0002");
      await s.as(W, "SELECT app.integration_archive($1, $2)", [a.id, a.integration], web(a));
      expect((await s.refused(W, sql.reserve, [a.id, a.integration], web(a))).message).toBe(
        "Archived integrations cannot get API clients",
      );
    });
  });

  it("the web app can no longer record a client without a reservation (decision B)", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      expect(
        (
          await s.refused(
            W,
            "SELECT app.integration_api_client_add($1, $2, 'direct1')",
            [a.id, a.integration],
            web(a),
          )
        ).code,
      ).toBe("42501");
    });
  });
});

describe.skipIf(!hasTestDatabase)("0051 revoked clients -> durable delete tasks", () => {
  it("revoke and archive create exactly one delete task per client, in the same transaction", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const t = (await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t;
      await s.as(W, sql.confirm, [a.id, a.integration, t, "second1"], web(a));

      await s.as(W, sql.revoke, [a.id, a.integration, a.clientId], web(a));
      const deletes = () =>
        s.q(
          "SELECT cognito_client_id, state, created_by_user_id FROM integration_cognito_tasks WHERE organization_id=$1 AND kind='delete' ORDER BY cognito_client_id",
          [a.id],
        );
      expect((await deletes()).rows).toEqual([
        { cognito_client_id: a.clientId, state: "open", created_by_user_id: a.admin },
      ]);

      // A failed revocation (statement rolled back) leaves no task behind.
      expect((await s.refused(W, sql.revoke, [a.id, a.integration, a.clientId], web(a))).code).toBe(
        "P0002",
      );

      await s.as(W, "SELECT app.integration_archive($1, $2)", [a.id, a.integration], web(a));
      expect((await deletes()).rows).toEqual([
        { cognito_client_id: a.clientId, state: "open", created_by_user_id: a.admin },
        { cognito_client_id: "second1", state: "open", created_by_user_id: a.admin },
      ]);
    });
  });

  it("PostgreSQL refuses revoked, archived and never-confirmed clients whatever the clean-up state", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const me = "SELECT * FROM app.api_me()";
      const api = INTEGRATION_ROLES.api;
      // A created-but-never-saved Cognito client (abandoned with its id; clean-up still open).
      const t = (await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t;
      await s.as(W, sql.abandon, [a.id, a.integration, t, "orphanX"], web(a));
      expect((await s.refused(api, me, [], { ...s.apiCtx(a), clientId: "orphanX" })).message).toBe(
        "api_client_inactive",
      );
      // A Cognito client nobody knows.
      expect(
        (await s.refused(api, me, [], { ...s.apiCtx(a), clientId: "unknownClient" })).message,
      ).toBe("api_client_inactive");
      // A revoked client whose delete task is still open.
      expect((await s.as(api, me, [], s.apiCtx(a))).rows).toHaveLength(1);
      await s.as(W, sql.revoke, [a.id, a.integration, a.clientId], web(a));
      expect((await s.refused(api, me, [], s.apiCtx(a))).message).toBe("api_client_inactive");
    });
  });
});

describe.skipIf(!hasTestDatabase)("0051 clean-up runner (claim / complete / fail / retry)", () => {
  it("claims only known client ids of this organization, leases them once, completes with the token", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const b = await s.createOrg("b");
      await s.as(W, sql.revoke, [a.id, a.integration, a.clientId], web(a));
      await s.as(W, sql.revoke, [b.id, b.integration, b.clientId], web(b));
      // A reservation without a client id is not for the web runner (13.8 worker, by name).
      const t = (await s.as(W, sql.reserve, [a.id, a.integration], web(a))).rows[0].t;
      await s.q(
        "UPDATE integration_cognito_tasks SET reserve_expires_at = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute' WHERE id=$1",
        [t],
      );

      const claimed = (await s.as(W, sql.claim, [a.id, 10], web(a))).rows;
      expect(claimed).toEqual([
        {
          task_id: expect.any(String),
          integration_id: a.integration,
          kind: "delete",
          cognito_client_id: a.clientId,
          lease_token: expect.any(String),
        },
      ]);
      expect((await s.as(W, sql.claim, [a.id, 10], web(a))).rows).toEqual([]); // leased
      const [c] = claimed;
      expect(
        await s.refused(W, sql.complete, [a.id, c.task_id, randomUUID(), "deleted"], web(a)),
      ).toEqual({
        code: "42501",
        message: "cleanup_lease_invalid",
      });
      expect(
        (await s.refused(W, sql.complete, [a.id, c.task_id, c.lease_token, "bogus"], web(a))).code,
      ).toBe("22023");
      // B's admin cannot complete A's task (context B, organization B: not found).
      expect(
        (await s.refused(W, sql.complete, [b.id, c.task_id, c.lease_token, "deleted"], web(b)))
          .code,
      ).toBe("42501");

      await s.as(W, sql.complete, [a.id, c.task_id, c.lease_token, "already_gone"], web(a));
      expect(await task(s, c.task_id)).toMatchObject({
        state: "done",
        outcome: "already_gone",
        lease_token: null,
        attempts: 1,
      });
      // Done stays done.
      expect(
        (await s.refused(W, sql.complete, [a.id, c.task_id, c.lease_token, "deleted"], web(a)))
          .code,
      ).toBe("42501");
      // B's task is untouched and only B's admin can claim it.
      expect((await s.refused(W, sql.claim, [b.id, 10], web(a))).code).toBe("42501");
      expect(
        (await s.as(W, sql.claim, [b.id, 10], web(b))).rows.map((r) => r.cognito_client_id),
      ).toEqual([b.clientId]);
    });
  });

  it("never hands out a client that has a non-revoked API client row", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      // A delete task for the ACTIVE client (e.g. a manual repair mistake).
      await s.q(
        "INSERT INTO integration_cognito_tasks (organization_id, integration_id, kind, cognito_client_id) VALUES ($1,$2,'delete',$3)",
        [a.id, a.integration, a.clientId],
      );
      expect((await s.as(W, sql.claim, [a.id, 10], web(a))).rows).toEqual([]);
    });
  });

  it("failures back off 1 m, 5 m, 15 m, 1 h, 6 h ...; the 10th failure needs attention; retry reopens", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      await s.as(W, sql.revoke, [a.id, a.integration, a.clientId], web(a));
      const delays: string[] = [];
      const states: string[] = [];
      let id = "";
      for (let n = 1; n <= 10; n++) {
        await s.q(
          "UPDATE integration_cognito_tasks SET next_attempt_at = now() - interval '1 second' WHERE organization_id=$1",
          [a.id],
        );
        const [c] = (await s.as(W, sql.claim, [a.id, 10], web(a))).rows;
        expect(c, `attempt ${n}`).toBeTruthy();
        id = c.task_id;
        const failed = await s.as(
          W,
          sql.fail,
          [a.id, c.task_id, c.lease_token, "cognito_throttled"],
          web(a),
        );
        states.push(failed.rows[0].state);
        const d = await s.q(
          "SELECT (next_attempt_at - now())::text AS d FROM integration_cognito_tasks WHERE id=$1",
          [id],
        );
        delays.push(d.rows[0].d);
      }
      expect(delays.slice(0, 6)).toEqual([
        "00:01:00",
        "00:05:00",
        "00:15:00",
        "01:00:00",
        "06:00:00",
        "06:00:00",
      ]);
      expect(states).toEqual([...Array(9).fill("open"), "needs_attention"]);
      expect(await task(s, id)).toMatchObject({
        attempts: 10,
        last_error_code: "cognito_throttled",
      });
      await s.q(
        "UPDATE integration_cognito_tasks SET next_attempt_at = now() - interval '1 second' WHERE id=$1",
        [id],
      );
      expect((await s.as(W, sql.claim, [a.id, 10], web(a))).rows).toEqual([]);

      const listed = (await s.as(W, sql.tasks, [a.id, a.integration], web(a))).rows;
      expect(listed).toEqual([
        expect.objectContaining({
          task_id: id,
          kind: "delete",
          state: "needs_attention",
          attempts: 10,
        }),
      ]);
      expect(Object.keys(listed[0])).not.toContain("cognito_client_id");

      await s.as(W, sql.retry, [a.id, id], web(a));
      expect(await task(s, id)).toMatchObject({
        state: "open",
        attempts: 0,
        last_error_code: null,
      });
      expect(await s.refused(W, sql.retry, [a.id, id], web(a))).toEqual({
        code: "23514",
        message: "Only clean-up tasks that need attention can be retried",
      });
      expect((await s.as(W, sql.claim, [a.id, 10], web(a))).rows).toHaveLength(1);
    });
  });

  it("an unsafe error code is stored as unknown_error; an expired lease after the last attempt needs attention", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      await s.as(W, sql.revoke, [a.id, a.integration, a.clientId], web(a));
      const [c] = (await s.as(W, sql.claim, [a.id, 10], web(a))).rows;
      await s.as(
        W,
        sql.fail,
        [a.id, c.task_id, c.lease_token, "AccessDenied: arn:aws:..."],
        web(a),
      );
      expect(await task(s, c.task_id)).toMatchObject({ last_error_code: "unknown_error" });

      await s.q(
        "UPDATE integration_cognito_tasks SET attempts = 10, lease_token = gen_random_uuid(), lease_expires_at = now() - interval '1 second' WHERE id=$1",
        [c.task_id],
      );
      expect((await s.as(W, sql.claim, [a.id, 10], web(a))).rows).toEqual([]);
      expect(await task(s, c.task_id)).toMatchObject({
        state: "needs_attention",
        last_error_code: "lease_expired",
        lease_token: null,
      });
    });
  });

  it("non-admins and the integration roles cannot run the clean-up", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const coordinator = { userId: a.coordinator, orgId: a.id };
      for (const [q, params] of [
        [sql.claim, [a.id, 10]],
        [sql.tasks, [a.id, a.integration]],
        [sql.retry, [a.id, randomUUID()]],
        [sql.fail, [a.id, randomUUID(), randomUUID(), "x"]],
      ] as const) {
        expect((await s.refused(W, q, [...params], coordinator)).code, q).toBe("42501");
        for (const role of Object.values(INTEGRATION_ROLES)) {
          expect((await s.refused(role, q, [...params])).code, `${role} ${q}`).toBe("42501");
        }
      }
      // The app role cannot touch the task table directly.
      expect((await s.refused(W, "SELECT 1 FROM integration_cognito_tasks", [], web(a))).code).toBe(
        "42501",
      );
      expect(
        (
          await s.refused(
            W,
            "UPDATE integration_cognito_tasks SET state='done' WHERE false",
            [],
            web(a),
          )
        ).code,
      ).toBe("42501");
    });
  });
});

describe.skipIf(!hasTestDatabase)("0051 two runners at the same time", () => {
  it("never get the same task (FOR UPDATE SKIP LOCKED), and a crash leaves it for the next run", async () => {
    const setup = new pg.Client({ connectionString: TEST_DB.admin });
    const r1 = new pg.Client({ connectionString: TEST_DB.admin });
    const r2 = new pg.Client({ connectionString: TEST_DB.admin });
    await Promise.all([setup.connect(), r1.connect(), r2.connect()]);
    let org: Org | undefined;
    try {
      // Committed fixture (removed in finally).
      await setup.query("BEGIN");
      org = await new Session(setup).createOrg("conc");
      await setup.query(
        "UPDATE integration_api_clients SET status='revoked', revoked_at=now() WHERE cognito_client_id=$1",
        [org.clientId],
      );
      await setup.query("COMMIT");

      const asAdmin = async (c: pg.Client) => {
        await c.query("BEGIN");
        await c.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [org!.admin, org!.id],
        );
        await c.query(`SET LOCAL ROLE ${W}`);
      };
      await asAdmin(r1);
      await asAdmin(r2);
      const first = await r1.query(sql.claim, [org.id, 10]);
      const second = await r2.query(sql.claim, [org.id, 10]);
      expect(first.rows.map((r) => r.cognito_client_id)).toEqual([org.clientId]);
      expect(second.rows).toEqual([]);
      // Runner 1 "crashes" (rolls back): the task is free again for the next run.
      await r1.query("ROLLBACK");
      await r2.query("ROLLBACK");
      await asAdmin(r2);
      expect((await r2.query(sql.claim, [org.id, 10])).rows).toHaveLength(1);
      await r2.query("ROLLBACK");
    } finally {
      if (org) {
        const ids = [org.owner, org.admin, org.coordinator, org.learner1, org.learner2];
        await setup.query("DELETE FROM organizations WHERE id = $1", [org.id]);
        await setup.query("DELETE FROM users WHERE id = ANY($1)", [ids]);
      }
      await Promise.all([setup.end(), r1.end(), r2.end()]);
    }
  });
});
