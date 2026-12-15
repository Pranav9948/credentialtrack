import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MEMBER_ROLES, hasPermission } from "@/server/authz/permissions";
import {
  ALLOW_LISTS,
  ALL_SCOPES,
  APP_ROLE,
  INTEGRATION_ROLES,
  INTERNAL_FUNCTIONS,
  WEB_ADMIN_FUNCTIONS,
  inTransaction,
  nullCall,
  type IntegrationRole,
} from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.2: the three integration login roles (design 14.2; tests 22a-22d, 22f-22i).
 * 22e (two organizations) is in cross-tenant-integrations.test.ts. 22j (IAM per Lambda secret)
 * needs the CDK constructs of step 13.8 and is not part of this file.
 */
const ROLES = Object.values(INTEGRATION_ROLES) as IntegrationRole[];
const ALL_INTEGRATION_FUNCTIONS = ROLES.flatMap((r) => ALLOW_LISTS[r]);

/** Scope -> permission (design 16.1; certificates.read resolved in 13.1 from the code). */
const SCOPE_PERMISSION: Record<string, string> = {
  "events.read": "integrations:manage",
  "events.replay": "integrations:manage",
  "members.read": "members:view",
  "enrollments.read": "enrollments:view",
  "enrollments.write": "learners:enroll",
  "certificates.read": "certificates:issue",
};

describe.skipIf(!hasTestDatabase)("Stage 13 integration roles", () => {
  let admin: pg.Client;
  // This file claims events (processor_claim_events): see acquireProcessorQueueLock.
  let releaseQueueLock: () => Promise<void>;

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
  }, 120_000);
  afterAll(async () => {
    await admin.end();
    await releaseQueueLock?.();
  });

  /** Every non-extension function in schemas app and public `role` may execute. */
  async function executable(role: string): Promise<string[]> {
    const { rows } = await admin.query(
      `SELECT p.oid::regprocedure::text AS sig
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('app', 'public', 'drizzle')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d
                           WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid
                             AND d.deptype = 'e')
          AND has_function_privilege($1, p.oid, 'EXECUTE')
        ORDER BY 1`,
      [role],
    );
    return rows.map((r) => r.sig as string);
  }

  // ------------------------------------------------------------------ 22a inventory
  describe("22a role inventory", () => {
    it.each(ROLES)(
      "%s: login-capable shape, no privileged attribute, no membership",
      async (role) => {
        const { rows } = await admin.query(
          `SELECT rolsuper, rolreplication, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit,
                (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS member_of,
                (SELECT count(*)::int FROM pg_auth_members m WHERE m.roleid = r.oid) AS members
           FROM pg_roles r WHERE rolname = $1`,
          [role],
        );
        expect(rows).toEqual([
          {
            rolsuper: false,
            rolreplication: false,
            rolbypassrls: false,
            rolcreatedb: false,
            rolcreaterole: false,
            rolinherit: false,
            member_of: 0,
            members: 0,
          },
        ]);
      },
    );

    it.each(ROLES)("%s: no privilege on any table, view or sequence", async (role) => {
      const { rows } = await admin.query(
        `SELECT n.nspname || '.' || c.relname AS rel
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
            AND (CASE WHEN c.relkind = 'S'
                      THEN has_sequence_privilege($1, c.oid, 'USAGE,SELECT,UPDATE')
                      ELSE has_table_privilege($1, c.oid,
                             'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') END)`,
        [role],
      );
      expect(rows).toEqual([]);
    });

    it.each(ROLES)(
      "%s: CONNECT and USAGE on app only (no TEMP, no public, no CREATE)",
      async (role) => {
        const { rows } = await admin.query(
          `SELECT has_database_privilege($1, current_database(), 'CONNECT') AS connect,
                has_database_privilege($1, current_database(), 'TEMPORARY') AS temp,
                has_schema_privilege($1, 'app', 'USAGE') AS app_usage,
                has_schema_privilege($1, 'app', 'CREATE') AS app_create,
                has_schema_privilege($1, 'public', 'USAGE') AS public_usage,
                has_schema_privilege($1, 'public', 'CREATE') AS public_create`,
          [role],
        );
        expect(rows[0]).toEqual({
          connect: true,
          temp: false,
          app_usage: true,
          app_create: false,
          public_usage: false,
          public_create: false,
        });
      },
    );

    it.each(ROLES)("%s: executable functions equal its allow-list exactly", async (role) => {
      expect(await executable(role)).toEqual([...ALLOW_LISTS[role]].sort());
    });
  });

  // ------------------------------------------------------------- 22b cross-role matrix
  describe("22b cross-role denial", () => {
    it.each(ROLES)("%s cannot execute any function of the other two roles", async (role) => {
      const others = ROLES.filter((r) => r !== role).flatMap((r) => ALLOW_LISTS[r]);
      expect(others.length).toBeGreaterThan(0);
      await inTransaction(async (s) => {
        for (const fn of others) {
          const { rows } = await s.q("SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok", [
            role,
            fn,
          ]);
          expect(rows[0].ok, `${role} -> ${fn}`).toBe(false);
          expect((await s.refused(role, nullCall(fn))).code, `${role} -> ${fn}`).toBe("42501");
        }
      });
    });

    it.each(ROLES)("%s cannot execute any web-app function", async (role) => {
      const web = (await executable(APP_ROLE)).filter(
        (f) => !ALL_INTEGRATION_FUNCTIONS.includes(f),
      );
      expect(web.length).toBeGreaterThan(50);
      expect(web).toEqual(expect.arrayContaining(WEB_ADMIN_FUNCTIONS));
      await inTransaction(async (s) => {
        const { rows } = await s.q(
          `SELECT p.oid::regprocedure::text AS sig,
                  p.prorettype = 'trigger'::regtype
                  OR EXISTS (SELECT 1 FROM unnest(p.proargtypes) t
                              JOIN pg_type ty ON ty.oid = t WHERE ty.typtype = 'p') AS not_callable
             FROM pg_proc p WHERE p.oid::regprocedure::text = ANY($1)`,
          [web],
        );
        for (const { sig, not_callable } of rows) {
          const priv = await s.q("SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok", [
            role,
            sig,
          ]);
          expect(priv.rows[0].ok, `${role} -> ${sig}`).toBe(false);
          if (!not_callable) {
            expect((await s.refused(role, nullCall(sig))).code, `${role} -> ${sig}`).toBe("42501");
          }
        }
      });
    });

    it.each(ROLES)("%s cannot read or change any table directly", async (role) => {
      const { rows: tables } = await admin.query(
        `SELECT c.relname AS t,
                (SELECT a.attname FROM pg_attribute a
                  WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                  ORDER BY a.attnum LIMIT 1) AS col
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`,
      );
      expect(tables.length).toBeGreaterThan(30);
      await inTransaction(async (s) => {
        for (const { t, col } of tables) {
          for (const sql of [
            `SELECT 1 FROM public."${t}" LIMIT 1`,
            `INSERT INTO public."${t}" DEFAULT VALUES`,
            `UPDATE public."${t}" SET "${col}" = "${col}" WHERE false`,
            `DELETE FROM public."${t}" WHERE false`,
          ]) {
            expect((await s.refused(role, sql)).code, `${role}: ${sql}`).toBe("42501");
          }
        }
      });
    });
  });

  // ------------------------------------------------------- 22c internal not callable
  describe("22c internal guard and cores", () => {
    it("no login role (app or integration) may execute an internal function", async () => {
      for (const fn of INTERNAL_FUNCTIONS) {
        for (const role of [APP_ROLE, ...ROLES, "public"]) {
          const { rows } = await admin.query(
            "SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok",
            [role, fn],
          );
          expect(rows[0].ok, `${role} -> ${fn}`).toBe(false);
        }
      }
    });

    it("calling the guard or the enrollment core directly is refused", async () => {
      await inTransaction(async (s) => {
        for (const role of [APP_ROLE, ...ROLES]) {
          for (const fn of [
            "app.integration_guard(uuid,text,text)",
            "app.integration_enroll_core(uuid,uuid,uuid,uuid,uuid,text)",
            "app.api_context(text)",
          ]) {
            expect((await s.refused(role, nullCall(fn))).code, `${role} -> ${fn}`).toBe("42501");
          }
        }
      });
    });
  });

  // ------------------------------------------------------- 22d definer hygiene
  describe("22d SECURITY DEFINER hygiene", () => {
    const NEW_FUNCTIONS = [
      ...ALL_INTEGRATION_FUNCTIONS,
      ...INTERNAL_FUNCTIONS,
      ...WEB_ADMIN_FUNCTIONS,
    ];

    it("every Stage 13 function is listed (no unlisted integration function exists)", async () => {
      const { rows } = await admin.query(
        `SELECT p.oid::regprocedure::text AS sig
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app'
            AND (p.proname LIKE 'ingest\\_%' OR p.proname LIKE 'processor\\_%'
                 OR p.proname LIKE 'api\\_%' OR p.proname LIKE 'integration\\_%'
                 OR p.proname = 'memberships_integration_guard')
          ORDER BY 1`,
      );
      expect(rows.map((r) => r.sig)).toEqual([...NEW_FUNCTIONS].sort());
    });

    it("definer, fixed search_path with pg_temp last, owner cannot log in, no PUBLIC", async () => {
      const { rows } = await admin.query(
        `SELECT p.oid::regprocedure::text AS sig, p.prosecdef, p.proconfig,
                o.rolname AS owner, o.rolcanlogin,
                has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
           FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
          WHERE p.oid::regprocedure::text = ANY($1)`,
        [NEW_FUNCTIONS],
      );
      expect(rows).toHaveLength(NEW_FUNCTIONS.length);
      for (const r of rows) {
        expect(r.prosecdef, r.sig).toBe(true);
        expect(r.proconfig, r.sig).toEqual(["search_path=pg_catalog, pg_temp"]);
        expect(r.owner, r.sig).toBe("credentialtrack_rls");
        expect(r.rolcanlogin, r.sig).toBe(false);
        expect(r.public_exec, r.sig).toBe(false);
      }
    });

    it("each integration function is granted to exactly one login role", async () => {
      for (const fn of [...ALL_INTEGRATION_FUNCTIONS, ...WEB_ADMIN_FUNCTIONS]) {
        const { rows } = await admin.query(
          `SELECT r FROM unnest($2::text[]) r WHERE has_function_privilege(r, $1, 'EXECUTE')`,
          [fn, [APP_ROLE, ...ROLES]],
        );
        expect(rows, fn).toHaveLength(1);
      }
    });

    it("no integration-role function takes an organization id", async () => {
      const { rows } = await admin.query(
        `SELECT p.oid::regprocedure::text AS sig, p.proargnames
           FROM pg_proc p WHERE p.oid::regprocedure::text = ANY($1)`,
        [ALL_INTEGRATION_FUNCTIONS],
      );
      for (const r of rows) {
        const inputs = ((r.proargnames as string[] | null) ?? []).filter((n) => n.startsWith("p_"));
        expect(
          inputs.filter((n) => /org/.test(n)),
          r.sig,
        ).toEqual([]);
      }
    });

    it("no SECURITY DEFINER function anywhere is owned by a runtime login role", async () => {
      const { rows } = await admin.query(
        `SELECT p.oid::regprocedure::text AS sig, o.rolname
           FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner
          WHERE p.prosecdef AND o.rolname = ANY($1)`,
        [[APP_ROLE, ...ROLES]],
      );
      expect(rows).toEqual([]);
    });
  });

  // ------------------------------------------------------- 22f guard refusals per role
  describe("22f guard refusals", () => {
    it("API: revoked client, foreign client, disabled/archived integration, suspended org, removed scope, demoted acting member, context mismatch, missing context", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        const b = await s.createOrg("b");
        const ctx = s.apiCtx(a);
        const me = "SELECT * FROM app.api_me()";
        expect((await s.as(INTEGRATION_ROLES.api, me, [], ctx)).rows).toHaveLength(1);

        const reason = async (sql: string, c = ctx, params: unknown[] = []) => {
          const r = await s.refused(INTEGRATION_ROLES.api, sql, params, c);
          expect(r.code).toBe("42501");
          return r.message;
        };
        expect(await reason(me, { ...ctx, clientId: b.clientId })).toBe("api_client_inactive");
        expect(await reason(me, { ...ctx, integrationId: "" })).toBe("integration_context_missing");
        expect(await reason(me, { ...ctx, orgId: b.id })).toBe("integration_context_mismatch");
        expect(await reason(me, { ...ctx, userId: a.admin })).toBe("integration_context_mismatch");

        // Scope removed in PostgreSQL: refused at once (no cache in the database).
        const list = "SELECT * FROM app.api_list_members(NULL, NULL, 10)";
        expect((await s.as(INTEGRATION_ROLES.api, list, [], ctx)).rows.length).toBeGreaterThan(0);
        await s.q("UPDATE integrations SET scopes = $2 WHERE id = $1", [
          a.integration,
          ALL_SCOPES.filter((x) => x !== "members.read"),
        ]);
        expect(await reason(list)).toBe("scope_not_allowed");

        await s.q(
          "UPDATE integration_api_clients SET status='revoked', revoked_at=now() WHERE cognito_client_id=$1",
          [a.clientId],
        );
        expect(await reason(me)).toBe("api_client_inactive");
        await s.q(
          "UPDATE integration_api_clients SET status='active', revoked_at=NULL WHERE cognito_client_id=$1",
          [a.clientId],
        );

        await s.q("UPDATE integrations SET status='disabled', disabled_at=now() WHERE id=$1", [
          a.integration,
        ]);
        expect(await reason(me)).toBe("integration_inactive");
        await s.q("UPDATE integrations SET status='active', disabled_at=NULL WHERE id=$1", [
          a.integration,
        ]);

        await s.q("UPDATE organizations SET status='suspended' WHERE id=$1", [a.id]);
        expect(await reason(me)).toBe("organization_inactive");
        await s.q("UPDATE organizations SET status='active' WHERE id=$1", [a.id]);

        // Make the Admin the acting member (the Owner cannot be demoted: last-owner rule).
        await s.q("UPDATE integrations SET acting_user_id=$2 WHERE id=$1", [
          a.integration,
          a.admin,
        ]);
        const adminCtx = { ...ctx, userId: a.admin };
        expect((await s.as(INTEGRATION_ROLES.api, me, [], adminCtx)).rows).toHaveLength(1);
        // Demoting the acting member is blocked by the new membership guard ...
        await s.q("SAVEPOINT demote");
        const demote = await s
          .q("UPDATE memberships SET role='coordinator' WHERE organization_id=$1 AND user_id=$2", [
            a.id,
            a.admin,
          ])
          .then(() => null)
          .catch((e: { code: string; message: string }) => ({ code: e.code, message: e.message }));
        await s.q("ROLLBACK TO SAVEPOINT demote");
        expect(demote).toEqual({
          code: "23514",
          message: "This member acts for an integration: reassign the integration first",
        });
        // ... and if it happens anyway (e.g. a manual repair), the API refuses.
        await s.q("ALTER TABLE memberships DISABLE TRIGGER memberships_integration_guard");
        await s.q(
          "UPDATE memberships SET role='coordinator' WHERE organization_id=$1 AND user_id=$2",
          [a.id, a.admin],
        );
        await s.q("ALTER TABLE memberships ENABLE TRIGGER memberships_integration_guard");
        expect(await reason(me, adminCtx)).toBe("acting_member_invalid");

        await s.q("UPDATE integrations SET status='archived', archived_at=now() WHERE id=$1", [
          a.integration,
        ]);
        expect(await reason(me)).toBe("integration_inactive");
      });
    });

    it("processor: wrong claim token, expired lease, not processing, disabled after claim, scope removed after claim", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        const P = INTEGRATION_ROLES.processor;
        const claim = await s.as(P, "SELECT * FROM app.processor_claim_events(50)");
        const mine = claim.rows.filter((r) => [a.eventPing, a.eventEnroll].includes(r.event_id));
        expect(mine).toHaveLength(2);
        const enroll = mine.find((r) => r.event_id === a.eventEnroll)!;
        const ping = mine.find((r) => r.event_id === a.eventPing)!;
        const handle = "SELECT app.processor_process_event($1, $2) AS r";

        const wrong = await s.refused(P, handle, [enroll.event_id, randomUUID()]);
        expect(wrong).toEqual({ code: "42501", message: "claim_invalid" });
        const crossed = await s.refused(P, handle, [enroll.event_id, ping.claim_token]);
        expect(crossed.message).toBe("claim_invalid");

        await s.q("UPDATE integrations SET scopes = $2 WHERE id = $1", [
          a.integration,
          ["events.read"],
        ]);
        expect((await s.refused(P, handle, [enroll.event_id, enroll.claim_token])).message).toBe(
          "scope_not_allowed",
        );
        await s.q("UPDATE integrations SET scopes = $2 WHERE id = $1", [a.integration, ALL_SCOPES]);

        await s.q("UPDATE integrations SET status='disabled', disabled_at=now() WHERE id=$1", [
          a.integration,
        ]);
        expect((await s.refused(P, handle, [enroll.event_id, enroll.claim_token])).message).toBe(
          "integration_inactive",
        );
        await s.q("UPDATE integrations SET status='active', disabled_at=NULL WHERE id=$1", [
          a.integration,
        ]);

        await s.q(
          "UPDATE inbound_events SET lease_expires_at = now() - interval '1 second' WHERE id=$1",
          [enroll.event_id],
        );
        expect((await s.refused(P, handle, [enroll.event_id, enroll.claim_token])).message).toBe(
          "claim_invalid",
        );

        const done = await s.as(P, handle, [ping.event_id, ping.claim_token]);
        expect(done.rows[0].r).toEqual({ result: "pong" });
        expect((await s.refused(P, handle, [ping.event_id, ping.claim_token])).message).toBe(
          "claim_invalid",
        );
      });
    });

    it("ingest: inactive integration, foreign or revoked secret, event type not allowed", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        const b = await s.createOrg("b");
        const I = INTEGRATION_ROLES.ingest;
        const record = "SELECT * FROM app.ingest_record_event($1, $2, $3, $4, '{}'::jsonb, $5)";
        const sha = "a".repeat(64);
        expect(
          (await s.refused(I, record, [a.integration, b.secret, "d-1", "ping", sha])).message,
        ).toBe("secret_invalid");
        await s.q(
          "UPDATE integrations SET allowed_event_types = '{enrollment.requested}' WHERE id=$1",
          [a.integration],
        );
        const notAllowed = await s.refused(I, record, [
          a.integration,
          a.secret,
          "d-2",
          "ping",
          sha,
        ]);
        expect(notAllowed).toEqual({ code: "23514", message: "event_type_not_allowed" });
        await s.q(
          `UPDATE integration_signing_secrets SET status='revoked', revoked_at=now(), kms_key_arn=NULL,
             encrypted_data_key=NULL, iv=NULL, ciphertext=NULL, auth_tag=NULL WHERE id=$1`,
          [a.secret],
        );
        expect(
          (
            await s.refused(I, record, [
              a.integration,
              a.secret,
              "d-3",
              "enrollment.requested",
              sha,
            ])
          ).message,
        ).toBe("secret_invalid");
        expect(
          (await s.as(I, "SELECT * FROM app.ingest_active_signing_secrets($1)", [a.integration]))
            .rows,
        ).toEqual([]);
        await s.q("UPDATE integrations SET status='disabled', disabled_at=now() WHERE id=$1", [
          a.integration,
        ]);
        expect(
          (await s.refused(I, record, [a.integration, a.secret, "d-4", "ping", sha])).message,
        ).toBe("integration_inactive");
        expect(
          (await s.as(I, "SELECT * FROM app.ingest_resolve_integration($1)", [a.publicId])).rows,
        ).toEqual([]);
      });
    });
  });

  // ----------------------------------------------------- 22g reuse of existing rules
  describe("22g existing enrollment rules and permission map", () => {
    it("the existing guard trigger, unique index and audit apply to integration enrollments", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        const ctx = s.apiCtx(a);
        const A = INTEGRATION_ROLES.api;
        const enroll = "SELECT * FROM app.api_enroll_learner($1, $2)";

        const closed = await s.refused(A, enroll, [a.closedCohort, a.learner2], ctx);
        expect(closed).toEqual({
          code: "23514",
          message: "This cohort is not open for new enrollments",
        });
        const archived = await s.refused(A, enroll, [a.archivedCohort, a.learner2], ctx);
        expect(archived).toEqual({
          code: "23514",
          message: "Archived programs cannot receive new enrollments",
        });
        const notLearner = await s.refused(A, enroll, [a.cohort, a.coordinator], ctx);
        expect(notLearner).toEqual({ code: "P0002", message: "learner_not_found" });

        const created = await s.as(A, enroll, [a.cohort, a.learner2], ctx);
        expect(created.rows[0].outcome).toBe("created");
        const again = await s.as(A, enroll, [a.cohort, a.learner2], ctx);
        expect(again.rows[0]).toEqual({
          enrollment_id: created.rows[0].enrollment_id,
          outcome: "already_enrolled",
        });

        const audit = await s.q(
          `SELECT organization_id, actor_user_id, details FROM audit_events
            WHERE action = 'enrollment.created' AND target_id = $1`,
          [created.rows[0].enrollment_id],
        );
        expect(audit.rows).toEqual([
          {
            organization_id: a.id,
            actor_user_id: a.owner,
            details: {
              cohortId: a.cohort,
              userId: a.learner2,
              integrationId: a.integration,
              source: "api",
            },
          },
        ]);
        const row = await s.q(
          "SELECT organization_id, enrolled_by_user_id, status FROM enrollments WHERE id=$1",
          [created.rows[0].enrollment_id],
        );
        expect(row.rows[0]).toEqual({
          organization_id: a.id,
          enrolled_by_user_id: a.owner,
          status: "active",
        });
      });
    });

    it("the SQL scope -> role map equals permissions.ts", async () => {
      for (const scope of ALL_SCOPES) {
        const { rows } = await admin.query(
          "SELECT app.integration_scope_roles($1)::text[] AS roles",
          [scope],
        );
        const expected = MEMBER_ROLES.filter((r) => hasPermission(r, SCOPE_PERMISSION[scope]));
        expect([...rows[0].roles].sort(), scope).toEqual([...expected].sort());
      }
      expect(hasPermission("assessor", "certificates:issue")).toBe(false);
    });
  });

  // ------------------------------------------------------------- 22h web isolation
  describe("22h web app role isolation", () => {
    it("credentialtrack_app is not a member of any integration role and cannot call their functions", async () => {
      for (const role of ROLES) {
        const { rows } = await admin.query("SELECT pg_has_role($1, $2, 'MEMBER') AS m", [
          APP_ROLE,
          role,
        ]);
        expect(rows[0].m, role).toBe(false);
      }
      await inTransaction(async (s) => {
        for (const fn of ALL_INTEGRATION_FUNCTIONS) {
          expect((await s.refused(APP_ROLE, nullCall(fn))).code, fn).toBe("42501");
        }
      });
    });
  });

  // ------------------------------------------------------------ 22i temp shadowing
  describe("22i temporary-table shadowing", () => {
    it.each(ROLES)("%s cannot create temporary tables", async (role) => {
      await inTransaction(async (s) => {
        expect((await s.refused(role, "CREATE TEMP TABLE shadow (id int)")).code).toBe("42501");
      });
    });

    it("a temporary table named like a referenced table does not change a function's result", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        await s.q(
          "CREATE TEMP TABLE integrations (id uuid, name text, organization_id uuid, scopes text[]) ON COMMIT DROP",
        );
        await s.q("INSERT INTO pg_temp.integrations VALUES ($1, 'SHADOW', $2, '{}')", [
          a.integration,
          a.id,
        ]);
        await s.q(
          "CREATE TEMP TABLE organizations (id uuid, name text, status text) ON COMMIT DROP",
        );
        await s.q("INSERT INTO pg_temp.organizations VALUES ($1, 'SHADOW', 'active')", [a.id]);
        const me = await s.as(INTEGRATION_ROLES.api, "SELECT * FROM app.api_me()", [], s.apiCtx(a));
        expect(me.rows).toEqual([
          { integration_name: "a HR", organization_name: "Integration test a", scopes: ALL_SCOPES },
        ]);
      });
    });
  });

  // ------------------------------------------------------ functional flow (supporting)
  describe("end-to-end database flow", () => {
    it("ingest -> claim -> handle -> complete; duplicates; failures, backoff and dead letters; replay", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        const I = INTEGRATION_ROLES.ingest;
        const P = INTEGRATION_ROLES.processor;
        const A = INTEGRATION_ROLES.api;
        // Park the fixture events so only the new one is claimed for this org.
        await s.q(
          "UPDATE inbound_events SET next_attempt_at = now() + interval '1 day' WHERE organization_id=$1",
          [a.id],
        );

        const resolved = await s.as(I, "SELECT * FROM app.ingest_resolve_integration($1)", [
          a.publicId,
        ]);
        expect(resolved.rows).toEqual([
          {
            integration_id: a.integration,
            organization_id: a.id,
            allowed_event_types: ["ping", "enrollment.requested"],
            rate_limits: {},
          },
        ]);
        const secrets = await s.as(
          I,
          "SELECT secret_id, organization_id FROM app.ingest_active_signing_secrets($1)",
          [a.integration],
        );
        expect(secrets.rows).toEqual([{ secret_id: a.secret, organization_id: a.id }]);

        const payload = { cohortId: a.cohort, learnerId: a.learner2 };
        const record =
          "SELECT * FROM app.ingest_record_event($1, $2, $3, 'enrollment.requested', $4::jsonb, $5)";
        const sha = "b".repeat(64);
        const first = await s.as(I, record, [
          a.integration,
          a.secret,
          "hr-1",
          JSON.stringify(payload),
          sha,
        ]);
        expect(first.rows[0]).toMatchObject({
          event_status: "pending",
          duplicate: false,
          payload_conflict: false,
        });
        const dup = await s.as(I, record, [
          a.integration,
          a.secret,
          "hr-1",
          JSON.stringify(payload),
          sha,
        ]);
        expect(dup.rows[0]).toMatchObject({
          event_id: first.rows[0].event_id,
          duplicate: true,
          payload_conflict: false,
        });
        const conflict = await s.as(I, record, [
          a.integration,
          a.secret,
          "hr-1",
          "{}",
          "c".repeat(64),
        ]);
        expect(conflict.rows[0]).toMatchObject({ duplicate: true, payload_conflict: true });

        const claimed = (await s.as(P, "SELECT * FROM app.processor_claim_events(50)")).rows.filter(
          (r) => r.event_id === first.rows[0].event_id,
        );
        expect(claimed).toHaveLength(1);
        const { event_id, claim_token } = claimed[0];
        const handled = await s.as(P, "SELECT app.processor_process_event($1, $2) AS r", [
          event_id,
          claim_token,
        ]);
        expect(handled.rows[0].r).toMatchObject({ outcome: "created" });
        const ev = await s.q(
          "SELECT status, attempts, completed_at IS NOT NULL AS done FROM inbound_events WHERE id=$1",
          [event_id],
        );
        expect(ev.rows[0]).toEqual({ status: "succeeded", attempts: 1, done: true });
        const attempts = await s.q(
          "SELECT attempt_no, outcome FROM inbound_event_attempts WHERE event_id=$1",
          [event_id],
        );
        expect(attempts.rows).toEqual([{ attempt_no: 1, outcome: "succeeded" }]);

        // Transient failures: backoff 1 m, 5 m, 15 m, 1 h, 4 h (each +-20 %, 0054), then dead
        // letter after 6.
        const second = await s.as(I, record, [
          a.integration,
          a.secret,
          "hr-2",
          JSON.stringify(payload),
          sha,
        ]);
        const id2 = second.rows[0].event_id;
        const delays: number[] = [];
        for (let n = 1; n <= 6; n++) {
          await s.q(
            "UPDATE inbound_events SET next_attempt_at = now() - interval '1 second' WHERE id=$1",
            [id2],
          );
          const c = (await s.as(P, "SELECT * FROM app.processor_claim_events(50)")).rows.find(
            (r) => r.event_id === id2,
          );
          expect(c, `attempt ${n}`).toBeTruthy();
          const f = await s.as(
            P,
            "SELECT * FROM app.processor_fail_event($1, $2, 'database_unavailable', false)",
            [id2, c.claim_token],
          );
          if (n < 6) {
            expect(f.rows[0].event_status).toBe("retrying");
            const d = await s.q(
              "SELECT extract(epoch FROM next_attempt_at - clock_timestamp())::float8 AS d FROM inbound_events WHERE id=$1",
              [id2],
            );
            delays.push(d.rows[0].d);
          } else {
            expect(f.rows[0]).toEqual({ event_status: "dead_lettered", next_attempt_at: null });
          }
        }
        const bases = [60, 300, 900, 3600, 14400];
        delays.forEach((d, i) => {
          expect(d, `delay ${i + 1}`).toBeGreaterThanOrEqual(bases[i] * 0.8 - 5);
          expect(d, `delay ${i + 1}`).toBeLessThanOrEqual(bases[i] * 1.2);
        });
        const dl = await s.q(
          "SELECT count(*)::int AS n FROM audit_events WHERE action='integration.event_dead_lettered' AND target_id=$1",
          [id2],
        );
        expect(dl.rows[0].n).toBe(1);

        // Permanent failure -> failed, no retry.
        const third = await s.as(I, record, [
          a.integration,
          a.secret,
          "hr-3",
          JSON.stringify(payload),
          sha,
        ]);
        const c3 = (await s.as(P, "SELECT * FROM app.processor_claim_events(50)")).rows.find(
          (r) => r.event_id === third.rows[0].event_id,
        );
        const f3 = await s.as(
          P,
          "SELECT * FROM app.processor_fail_event($1, $2, 'invalid_payload', true)",
          [c3.event_id, c3.claim_token],
        );
        expect(f3.rows[0].event_status).toBe("failed");

        // API replay of the dead-lettered event; not of a succeeded one.
        const ctx = s.apiCtx(a);
        const replay = await s.as(A, "SELECT app.api_replay_event($1) AS r", [id2], ctx);
        expect(replay.rows[0].r).toBe("pending");
        const notReplayable = await s.refused(
          A,
          "SELECT app.api_replay_event($1)",
          [event_id],
          ctx,
        );
        expect(notReplayable).toEqual({ code: "23514", message: "event_not_replayable" });
        const after = await s.q(
          "SELECT status, attempts, replay_count FROM inbound_events WHERE id=$1",
          [id2],
        );
        expect(after.rows[0]).toEqual({ status: "pending", attempts: 0, replay_count: 1 });
      });
    });

    it("expired leases are reclaimed (attempt recorded as lease_expired)", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        const P = INTEGRATION_ROLES.processor;
        const c = (await s.as(P, "SELECT * FROM app.processor_claim_events(50)")).rows.find(
          (r) => r.event_id === a.eventPing,
        );
        await s.q(
          "UPDATE inbound_events SET lease_expires_at = now() - interval '1 second' WHERE id=$1",
          [a.eventPing],
        );
        const again = (await s.as(P, "SELECT * FROM app.processor_claim_events(50)")).rows.find(
          (r) => r.event_id === a.eventPing,
        );
        expect(again).toBeTruthy();
        expect(again.claim_token).not.toBe(c.claim_token);
        const attempts = await s.q(
          "SELECT attempt_no, outcome FROM inbound_event_attempts WHERE event_id=$1 ORDER BY attempt_no",
          [a.eventPing],
        );
        expect(attempts.rows).toEqual([
          { attempt_no: 1, outcome: "lease_expired" },
          { attempt_no: 2, outcome: null },
        ]);
      });
    });

    it("idempotency keys: started, in progress, completed, mismatch", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        const ctx = s.apiCtx(a);
        const A = INTEGRATION_ROLES.api;
        const begin = "SELECT * FROM app.api_idempotency_begin($1, $2, $3)";
        const h = "d".repeat(64);
        expect((await s.as(A, begin, ["k-1", "POST /v1/enrollments", h], ctx)).rows[0].state).toBe(
          "started",
        );
        expect((await s.as(A, begin, ["k-1", "POST /v1/enrollments", h], ctx)).rows[0].state).toBe(
          "in_progress",
        );
        await s.as(
          A,
          "SELECT app.api_idempotency_finish($1, 201::smallint, $2::jsonb)",
          ["k-1", '{"enrollmentId":"x"}'],
          ctx,
        );
        expect((await s.as(A, begin, ["k-1", "POST /v1/enrollments", h], ctx)).rows[0]).toEqual({
          state: "completed",
          response_status: 201,
          response_body: { enrollmentId: "x" },
        });
        expect(
          (await s.as(A, begin, ["k-1", "POST /v1/enrollments", "e".repeat(64)], ctx)).rows[0]
            .state,
        ).toBe("mismatch");
      });
    });

    it("retention clean-up purges payloads (30 d), deletes events (180 d), expires keys and retiring secrets", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        await s.q(
          `UPDATE inbound_events SET status='succeeded', completed_at = now() - interval '40 days'
            WHERE id=$1`,
          [a.eventPing],
        );
        await s.q(
          `UPDATE inbound_events SET status='failed', completed_at = now() - interval '200 days'
            WHERE id=$1`,
          [a.eventEnroll],
        );
        await s.q(
          "UPDATE integration_signing_secrets SET status='retiring', retire_at = now() - interval '1 minute' WHERE id=$1",
          [a.secret],
        );
        const r = await s.as(
          INTEGRATION_ROLES.processor,
          "SELECT app.processor_retention_cleanup() AS r",
        );
        expect(r.rows[0].r.payloadsPurged).toBeGreaterThanOrEqual(1);
        expect(r.rows[0].r.eventsDeleted).toBeGreaterThanOrEqual(1);
        expect(r.rows[0].r.secretsRetired).toBeGreaterThanOrEqual(1);
        const ping = await s.q(
          "SELECT payload, payload_purged_at IS NOT NULL AS purged FROM inbound_events WHERE id=$1",
          [a.eventPing],
        );
        expect(ping.rows[0]).toEqual({ payload: null, purged: true });
        expect(
          (await s.q("SELECT 1 FROM inbound_events WHERE id=$1", [a.eventEnroll])).rows,
        ).toEqual([]);
        const secret = await s.q(
          "SELECT status, ciphertext FROM integration_signing_secrets WHERE id=$1",
          [a.secret],
        );
        expect(secret.rows[0]).toEqual({ status: "revoked", ciphertext: null });
      });
    });

    it("web admin functions: create, rotate within limits, disable, archive, reassign", async () => {
      await inTransaction(async (s) => {
        const a = await s.createOrg("a");
        const web = { userId: a.admin, orgId: a.id };
        const W = APP_ROLE;
        const created = await s.as(
          W,
          "SELECT app.integration_create($1, 'Payroll', $2, $3) AS id",
          [a.id, ["members.read"], ["ping"]],
          web,
        );
        const id = created.rows[0].id;
        const row = await s.q(
          "SELECT public_id, acting_user_id, status FROM integrations WHERE id=$1",
          [id],
        );
        expect(row.rows[0].public_id).toMatch(/^int_[A-Za-z0-9]{22}$/);
        expect(row.rows[0]).toMatchObject({ acting_user_id: a.admin, status: "active" });

        const coordinator = await s.refused(
          W,
          "SELECT app.integration_disable($1, $2)",
          [a.id, id],
          { userId: a.coordinator, orgId: a.id },
        );
        expect(coordinator.code).toBe("42501");

        const arn = "arn:aws:kms:ap-southeast-2:123456789012:key/abc";
        const add = `SELECT app.integration_secret_add($1, $2, $3, $4, '\\x01'::bytea,
                       decode(repeat('00',12),'hex'), '\\x02'::bytea, decode(repeat('00',16),'hex')) AS v`;
        expect((await s.as(W, add, [a.id, id, randomUUID(), arn], web)).rows[0].v).toBe(1);
        expect((await s.as(W, add, [a.id, id, randomUUID(), arn], web)).rows[0].v).toBe(2);
        expect((await s.refused(W, add, [a.id, id, randomUUID(), arn], web)).code).toBe("23514");
        const statuses = await s.q(
          "SELECT version, status, retire_at > now() + interval '6 days' AS week FROM integration_signing_secrets WHERE integration_id=$1 ORDER BY version",
          [id],
        );
        expect(statuses.rows).toEqual([
          { version: 1, status: "retiring", week: true },
          { version: 2, status: "active", week: null },
        ]);

        // API clients only through reserve -> confirm (0051); at most two.
        const reserve = "SELECT app.integration_api_client_reserve($1, $2) AS t";
        const confirm = "SELECT app.integration_api_client_confirm($1, $2, $3, $4)";
        for (const n of [1, 2]) {
          const task = (await s.as(W, reserve, [a.id, id], web)).rows[0].t;
          await s.as(W, confirm, [a.id, id, task, `c${n}${id.slice(0, 8)}`], web);
        }
        expect((await s.refused(W, reserve, [a.id, id], web)).code).toBe("23514");

        // The web role can read its integration but never the secret table.
        expect(
          (await s.as(W, "SELECT count(*)::int AS n FROM integrations WHERE id=$1", [id], web))
            .rows[0].n,
        ).toBe(1);
        expect(
          (await s.refused(W, "SELECT 1 FROM integration_signing_secrets", [], web)).code,
        ).toBe("42501");

        // The acting member cannot leave until reassigned.
        await s.q("SAVEPOINT remove");
        const remove = await s
          .q("DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2", [a.id, a.admin])
          .then(() => null)
          .catch((e: { code: string; message: string }) => ({ code: e.code, message: e.message }));
        await s.q("ROLLBACK TO SAVEPOINT remove");
        expect(remove).toEqual({
          code: "23514",
          message: "This member acts for an integration: reassign the integration first",
        });
        await s.as(W, "SELECT app.integration_reassign($1, $2, $3)", [a.id, id, a.owner], web);
        expect(
          await s.refused(
            W,
            "SELECT app.integration_reassign($1, $2, $3)",
            [a.id, id, a.coordinator],
            web,
          ),
        ).toEqual({
          code: "23514",
          message: "The new acting member must be an active Owner or Admin",
        });

        await s.as(W, "SELECT app.integration_disable($1, $2)", [a.id, id], web);
        await s.as(W, "SELECT app.integration_archive($1, $2)", [a.id, id], web);
        const archived = await s.q(
          `SELECT i.status,
                  (SELECT count(*)::int FROM integration_signing_secrets s WHERE s.integration_id=i.id AND s.status <> 'revoked') AS live_secrets,
                  (SELECT count(*)::int FROM integration_api_clients c WHERE c.integration_id=i.id AND c.status='active') AS live_clients
             FROM integrations i WHERE i.id=$1`,
          [id],
        );
        expect(archived.rows[0]).toEqual({ status: "archived", live_secrets: 0, live_clients: 0 });
        // After reassignment the former acting member may leave.
        await s.q("DELETE FROM memberships WHERE organization_id=$1 AND user_id=$2", [
          a.id,
          a.admin,
        ]);
      });
    });
  });
});
