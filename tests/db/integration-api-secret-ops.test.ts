import { describe, expect, it } from "vitest";
import {
  APP_ROLE,
  INTEGRATION_ROLES,
  inTransaction,
  Session,
  type Org,
} from "./integration-fixture";
import { hasTestDatabase } from "./test-db";

/**
 * Migration 0053: durable API client-secret operations. The database functions are called
 * directly as the web app role (credentialtrack_app) with an Owner/Admin context, inside
 * rolled-back transactions. The service flows (Cognito fake, recovery runner) are covered in
 * integrations-admin.test.ts.
 */
const W = APP_ROLE;
const web = (o: Org) => ({ userId: o.admin, orgId: o.id });

const sql = {
  begin: "SELECT * FROM app.integration_api_secret_op_begin($1, $2, $3, $4, $5, $6)",
  finish: "SELECT app.integration_api_secret_op_finish($1, $2, $3, $4, $5, $6)",
  fail: "SELECT app.integration_api_secret_op_fail($1, $2, $3, $4) AS state",
  claim: "SELECT * FROM app.integration_api_secret_ops_claim($1, $2)",
  retry: "SELECT app.integration_api_secret_op_retry($1, $2)",
  list: "SELECT * FROM app.integration_api_secret_op_list($1, $2)",
  recorded: "SELECT app.integration_api_secret_recorded_ids($1)",
};

const op = async (s: Session, id: string) =>
  (await s.q("SELECT * FROM integration_api_secret_ops WHERE id = $1", [id])).rows[0];
const auditCount = async (s: Session, org: string) =>
  Number(
    (
      await s.q(
        "SELECT count(*)::int AS n FROM audit_events WHERE organization_id = $1 AND action LIKE 'integration.api_secret%'",
        [org],
      )
    ).rows[0].n,
  );

async function begin(
  s: Session,
  o: Org,
  kind: string,
  ids: string[],
  target: string | null = null,
): Promise<{ op_id: string; lease_token: string }> {
  return (await s.as(W, sql.begin, [o.id, o.integration, o.clientId, kind, ids, target], web(o)))
    .rows[0];
}

describe.skipIf(!hasTestDatabase)("0053 begin", () => {
  it("records the request with its audit entry and a 2-minute lease for the caller", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const started = await begin(s, a, "add", ["s1"]);
      expect(await op(s, started.op_id)).toMatchObject({
        kind: "add",
        state: "pending",
        known_secret_ids: ["s1"],
        secret_id: null,
        attempts: 1,
        lease_token: started.lease_token,
        requested_by_user_id: a.admin,
      });
      const audit = await s.q(
        "SELECT action, actor_user_id, details FROM audit_events WHERE organization_id = $1 AND action LIKE 'integration.api_secret%'",
        [a.id],
      );
      expect(audit.rows).toEqual([
        {
          action: "integration.api_secret_rotation_started",
          actor_user_id: a.admin,
          details: { apiClientId: expect.any(String), operationId: started.op_id },
        },
      ]);
      // The list shows it (IDs and states only).
      const { rows, fields } = await s.as(W, sql.list, [a.id, a.integration], web(a));
      expect(fields.map((f) => f.name)).toEqual([
        "op_id",
        "cognito_client_id",
        "kind",
        "state",
        "attempts",
        "next_attempt_at",
        "last_error_code",
        "created_at",
      ]);
      expect(rows).toMatchObject([{ op_id: started.op_id, kind: "add", state: "pending" }]);
    });
  });

  it("refuses a second open operation, wrong counts, bad input, and inactive clients", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const args = (kind: string, ids: unknown, target: string | null = null) => [
        a.id,
        a.integration,
        a.clientId,
        kind,
        ids,
        target,
      ];
      const refused = (kind: string, ids: unknown, target: string | null = null) =>
        s.refused(W, sql.begin, args(kind, ids, target), web(a));

      expect(await refused("add", ["s1", "s2"])).toEqual({
        code: "23514",
        message: "Two client secrets exist already: finish the rotation first",
      });
      expect(await refused("delete", ["s1"], "s1")).toEqual({
        code: "23514",
        message: "The last client secret cannot be deleted",
      });
      expect(await refused("delete", ["s1", "s2"], "s3")).toEqual({
        code: "P0002",
        message: "Client secret not found",
      });
      expect((await refused("rename", ["s1"])).message).toBe("invalid_kind");
      expect((await refused("add", ["s1"], "s1")).message).toBe("invalid_target");
      for (const bad of [[], ["s1", "s1"], ["a", "b", "c"], ["bad id"], ["x,y"], [null]]) {
        expect((await refused("add", bad)).message).toBe("invalid_secret_ids");
      }
      // Unknown or another integration's client.
      expect(
        await s.refused(
          W,
          sql.begin,
          [a.id, a.integration, "nosuchclient", "add", ["s1"], null],
          web(a),
        ),
      ).toEqual({ code: "P0002", message: "API client not found" });

      const first = await begin(s, a, "add", ["s1"]);
      expect(await refused("delete", ["s1", "s2"], "s1")).toEqual({
        code: "23514",
        message: "Another secret change for this API client is in progress",
      });
      // Closed: a new one may begin.
      await s.as(
        W,
        sql.finish,
        [a.id, first.op_id, first.lease_token, "reverted", null, false],
        web(a),
      );
      await begin(s, a, "add", ["s1"]);
    });
  });

  it("refuses a stale list (a recorded secret missing) and archived integrations", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const added = await begin(s, a, "add", ["s1"]);
      await s.as(
        W,
        sql.finish,
        [a.id, added.op_id, added.lease_token, "added", "s2", false],
        web(a),
      );
      // s2 is recorded: a list without it is out of date.
      expect(
        await s.refused(
          W,
          sql.begin,
          [a.id, a.integration, a.clientId, "add", ["s1"], null],
          web(a),
        ),
      ).toEqual({
        code: "23514",
        message: "The secret list is out of date",
      });
      // Deleting s1 (recorded s2 kept) is fine; afterwards s2 alone is the recorded set.
      const del = await begin(s, a, "delete", ["s1", "s2"], "s1");
      await s.as(W, sql.finish, [a.id, del.op_id, del.lease_token, "deleted", null, false], web(a));
      const recorded = await s.q(sql.recorded, [(await op(s, del.op_id)).api_client_id]);
      expect(recorded.rows[0].integration_api_secret_recorded_ids).toEqual(["s2"]);

      await s.q("UPDATE integrations SET status = 'archived', archived_at = now() WHERE id = $1", [
        a.integration,
      ]);
      expect(
        (
          await s.refused(
            W,
            sql.begin,
            [a.id, a.integration, a.clientId, "add", ["s2"], null],
            web(a),
          )
        ).message,
      ).toBe("Archived integrations cannot be changed");
    });
  });
});

describe.skipIf(!hasTestDatabase)("0053 table constraints", () => {
  it("known_secret_ids: 1-2 well-formed IDs, each checked on its own (no commas, no NULLs)", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const client = (
        await s.q("SELECT id FROM integration_api_clients WHERE cognito_client_id = $1", [
          a.clientId,
        ])
      ).rows[0].id;
      const insert = (known: unknown) =>
        s.q(
          `INSERT INTO integration_api_secret_ops (organization_id, integration_id, api_client_id,
                  cognito_client_id, kind, known_secret_ids, attempts, next_attempt_at)
           VALUES ($1, $2, $3, $4, 'add', $5, 1, now())`,
          [a.id, a.integration, client, a.clientId, known],
        );
      for (const bad of [["x,y"], ["s1", null], [null], [], ["a", "b", "c"], ["bad id"]]) {
        await s.q("SAVEPOINT bad");
        await expect(insert(bad)).rejects.toMatchObject({ code: "23514" });
        await s.q("ROLLBACK TO SAVEPOINT bad");
      }
      await insert(["s1", "s2"]);
    });
  });
});

describe.skipIf(!hasTestDatabase)("0053 finish and fail", () => {
  it("finish needs the holder's unexpired lease, a valid outcome, and is idempotent", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const o = await begin(s, a, "add", ["s1"]);
      const finish = (lease: string, outcome: string, secret: string | null) =>
        s.as(W, sql.finish, [a.id, o.op_id, lease, outcome, secret, false], web(a));
      const refusedFinish = (lease: string, outcome: string, secret: string | null) =>
        s.refused(W, sql.finish, [a.id, o.op_id, lease, outcome, secret, false], web(a));

      expect((await refusedFinish(a.id, "added", "s2")).message).toBe("secret_op_lease_invalid");
      expect((await refusedFinish(o.lease_token, "deleted", null)).message).toBe("invalid_outcome");
      expect((await refusedFinish(o.lease_token, "added", "s1")).message).toBe("invalid_secret_id");
      expect((await refusedFinish(o.lease_token, "added", null)).message).toBe("invalid_secret_id");
      expect((await refusedFinish(o.lease_token, "added", "bad id")).message).toBe(
        "invalid_secret_id",
      );

      await finish(o.lease_token, "added", "s2");
      expect(await op(s, o.op_id)).toMatchObject({
        state: "done",
        outcome: "added",
        secret_id: "s2",
        lease_token: null,
        lease_expires_at: null,
      });
      const audited = await auditCount(s, a.id);
      // Same outcome again (e.g. a lost commit acknowledgement): a no-op, no second audit entry.
      await finish(o.lease_token, "added", "s2");
      expect(await auditCount(s, a.id)).toBe(audited);
      // A different outcome is refused.
      expect((await refusedFinish(o.lease_token, "reverted", null)).message).toBe(
        "secret_op_lease_invalid",
      );
      expect((await refusedFinish(o.lease_token, "added", "s3")).message).toBe(
        "secret_op_lease_invalid",
      );
    });
  });

  it("an expired lease can no longer finish or fail", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const o = await begin(s, a, "add", ["s1"]);
      await s.q(
        "UPDATE integration_api_secret_ops SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
        [o.op_id],
      );
      expect(
        (
          await s.refused(
            W,
            sql.finish,
            [a.id, o.op_id, o.lease_token, "added", "s2", false],
            web(a),
          )
        ).message,
      ).toBe("secret_op_lease_invalid");
      expect(
        (await s.refused(W, sql.fail, [a.id, o.op_id, o.lease_token, "x"], web(a))).message,
      ).toBe("secret_op_lease_invalid");
    });
  });

  it("fail releases the lease with backoff; needs attention at 10 attempts", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const o = await begin(s, a, "add", ["s1"]);
      const failed = await s.as(
        W,
        sql.fail,
        [a.id, o.op_id, o.lease_token, "cognito_unavailable"],
        web(a),
      );
      expect(failed.rows[0].state).toBe("pending");
      const row = await op(s, o.op_id);
      expect(row).toMatchObject({
        lease_token: null,
        lease_expires_at: null,
        last_error_code: "cognito_unavailable",
      });
      const delay = await s.q(
        "SELECT extract(epoch FROM next_attempt_at - now())::int AS s FROM integration_api_secret_ops WHERE id = $1",
        [o.op_id],
      );
      expect(delay.rows[0].s).toBe(60);
      // Unsafe error codes are not stored as given.
      await s.q(
        "UPDATE integration_api_secret_ops SET attempts = 10, lease_token = $2, lease_expires_at = now() + interval '1 minute' WHERE id = $1",
        [o.op_id, o.lease_token],
      );
      const last = await s.as(W, sql.fail, [a.id, o.op_id, o.lease_token, "Secret: abc"], web(a));
      expect(last.rows[0].state).toBe("needs_attention");
      expect(await op(s, o.op_id)).toMatchObject({
        state: "needs_attention",
        last_error_code: "unknown_error",
      });
      // Retry: back to pending, due now, attempts reset.
      await s.as(W, sql.retry, [a.id, o.op_id], web(a));
      expect(await op(s, o.op_id)).toMatchObject({ state: "pending", attempts: 0 });
      expect(await s.refused(W, sql.retry, [a.id, o.op_id], web(a))).toEqual({
        code: "23514",
        message: "Only secret changes that need attention can be retried",
      });
    });
  });
});

describe.skipIf(!hasTestDatabase)("0053 claim (recovery runner)", () => {
  it("never claims while the request's lease is held; then claims with the protected IDs", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      // A recorded secret s2 (from a completed add) and an unfinished add that began with [s2].
      const first = await begin(s, a, "add", ["s1"]);
      await s.as(
        W,
        sql.finish,
        [a.id, first.op_id, first.lease_token, "added", "s2", false],
        web(a),
      );
      const del = await begin(s, a, "delete", ["s1", "s2"], "s1");
      await s.as(W, sql.finish, [a.id, del.op_id, del.lease_token, "deleted", null, false], web(a));
      const open = await begin(s, a, "add", ["s2"]);
      await s.q("UPDATE integration_api_secret_ops SET next_attempt_at = now() WHERE id = $1", [
        open.op_id,
      ]);
      expect((await s.as(W, sql.claim, [a.id, 5], web(a))).rows).toEqual([]);

      await s.q(
        "UPDATE integration_api_secret_ops SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
        [open.op_id],
      );
      const claimed = (await s.as(W, sql.claim, [a.id, 5], web(a))).rows;
      expect(claimed).toEqual([
        {
          op_id: open.op_id,
          integration_id: a.integration,
          cognito_client_id: a.clientId,
          kind: "add",
          secret_id: null,
          protected_secret_ids: ["s2"],
          lease_token: expect.any(String),
        },
      ]);
      expect(claimed[0].lease_token).not.toBe(open.lease_token);
      expect(await op(s, open.op_id)).toMatchObject({ attempts: 2 });
      // The old (request) lease is now invalid; the runner's works, and marks it recovered.
      expect(
        (
          await s.refused(
            W,
            sql.finish,
            [a.id, open.op_id, open.lease_token, "added", "s3", false],
            web(a),
          )
        ).message,
      ).toBe("secret_op_lease_invalid");
      await s.as(
        W,
        sql.finish,
        [a.id, open.op_id, claimed[0].lease_token, "reverted", null, true],
        web(a),
      );
      const audit = await s.q(
        "SELECT details FROM audit_events WHERE organization_id = $1 AND action = 'integration.api_secret_rotation_reverted'",
        [a.id],
      );
      expect(audit.rows).toEqual([
        { details: { apiClientId: expect.any(String), operationId: open.op_id, recovered: true } },
      ]);
    });
  });

  it("closes operations of revoked clients and parks expired leases at 10 attempts", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const o = await begin(s, a, "add", ["s1"]);
      await s.q(
        "UPDATE integration_api_secret_ops SET attempts = 10, lease_expires_at = now() - interval '1 second' WHERE id = $1",
        [o.op_id],
      );
      expect((await s.as(W, sql.claim, [a.id, 5], web(a))).rows).toEqual([]);
      expect(await op(s, o.op_id)).toMatchObject({
        state: "needs_attention",
        last_error_code: "lease_expired",
        lease_token: null,
      });

      await s.as(
        W,
        "SELECT app.integration_api_client_revoke($1, $2, $3)",
        [a.id, a.integration, a.clientId],
        web(a),
      );
      expect((await s.as(W, sql.claim, [a.id, 5], web(a))).rows).toEqual([]);
      expect(await op(s, o.op_id)).toMatchObject({ state: "done", outcome: "client_revoked" });
      const closed = await s.q(
        "SELECT details FROM audit_events WHERE organization_id = $1 AND action = 'integration.api_secret_operation_closed'",
        [a.id],
      );
      expect(closed.rows).toEqual([
        {
          details: {
            apiClientId: expect.any(String),
            operationId: o.op_id,
            reason: "client_revoked",
          },
        },
      ]);
    });
  });
});

describe.skipIf(!hasTestDatabase)("0053 permissions and tenant isolation", () => {
  it("only Owners/Admins of the current organization, only the web app role", async () => {
    await inTransaction(async (s) => {
      const a = await s.createOrg("a");
      const b = await s.createOrg("b");
      const o = await begin(s, a, "add", ["s1"]);
      const coordinator = { userId: a.coordinator, orgId: a.id };
      const calls: [string, unknown[]][] = [
        [sql.begin, [a.id, a.integration, a.clientId, "add", ["s1"], null]],
        [sql.finish, [a.id, o.op_id, o.lease_token, "reverted", null, false]],
        [sql.fail, [a.id, o.op_id, o.lease_token, "x"]],
        [sql.claim, [a.id, 5]],
        [sql.retry, [a.id, o.op_id]],
        [sql.list, [a.id, a.integration]],
      ];
      for (const [text, params] of calls) {
        expect((await s.refused(W, text, params, coordinator)).code).toBe("42501");
        // B's admin naming organization A (context is B).
        expect((await s.refused(W, text, params, web(b))).code).toBe("42501");
        for (const role of Object.values(INTEGRATION_ROLES)) {
          expect((await s.refused(role, text, params)).code).toBe("42501");
        }
      }
      // B's admin in B's own context: A's operation does not exist there.
      expect(
        await s.refused(
          W,
          sql.finish,
          [b.id, o.op_id, o.lease_token, "reverted", null, false],
          web(b),
        ),
      ).toEqual({ code: "P0002", message: "Secret change not found" });
      expect((await s.as(W, sql.list, [b.id, b.integration], web(b))).rows).toEqual([]);
      expect((await s.as(W, sql.claim, [b.id, 5], web(b))).rows).toEqual([]);
      // A's integration through B's organization.
      expect(
        await s.refused(
          W,
          sql.begin,
          [b.id, a.integration, a.clientId, "add", ["s1"], null],
          web(b),
        ),
      ).toEqual({ code: "P0002", message: "Integration not found" });
      // The internal helper is not executable by the web app.
      expect((await s.refused(W, sql.recorded, [o.op_id], web(a))).code).toBe("42501");
      // The table itself is not readable by the web app.
      expect(
        (await s.refused(W, "SELECT 1 FROM integration_api_secret_ops", [], web(a))).code,
      ).toBe("42501");
    });
  });
});
