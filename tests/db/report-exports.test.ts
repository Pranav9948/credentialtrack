import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, acquireExportJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 12.6: migration 0036 - report_exports, its guard and the trusted functions, on the real
 * test database as the restricted application role. Races use separate connections and wait
 * until PostgreSQL reports the second one blocked. Times are moved back by the test
 * administrator (triggers disabled for that one statement) to simulate leases, retries and
 * retention. The worker functions work across organizations, so this file holds the export job
 * lock for its whole run.
 */
describe.skipIf(!hasTestDatabase)("report exports - migration 0036 (real database)", () => {
  let admin: pg.Client;
  let app: pg.Pool;
  let releaseLock: () => Promise<void>;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
  }
  const A: Org = { id: randomUUID(), slug: `t126-${run}-a` };
  const B: Org = { id: randomUUID(), slug: `t126-${run}-b` };
  const people: Record<string, { id: string; org: Org; role: Role }> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const STAFF_TYPES = [
    "completion",
    "cohorts",
    "learners",
    "hours_summary",
    "hours_entries",
    "certificates",
  ];
  const MB = 1024 * 1024;
  const SHA = "a".repeat(64);
  let enrollmentA: string;

  async function replica(fn: () => Promise<unknown>) {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      await fn();
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  async function addPerson(who: string, role: Role | null, org: Org) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t126-${run}-${who}`,
      `t126-${run}-${who}@example.com`,
      `T126 ${who}`,
    ]);
    if (role) {
      await replica(() =>
        q(
          "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '3 years')",
          [org.id, id, role],
        ),
      );
    }
    people[who] = { id, org, role: role ?? "learner" };
  }

  /** Runs SQL as the app role with a person's session (transaction-local context). */
  async function as<T = Record<string, unknown>>(
    who: string,
    text: string,
    params: unknown[] = [],
    org?: Org,
  ): Promise<T[]> {
    const c = await app.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [people[who].id, (org ?? people[who].org).id],
      );
      const r = await c.query(text, params);
      await c.query("COMMIT");
      return r.rows as T[];
    } catch (error) {
      await c.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      c.release();
    }
  }
  /** The worker functions: app role, no session. */
  const worker = async (text: string, params: unknown[] = []) =>
    (await app.query(text, params)).rows;

  const request = (
    who: string,
    type = "learners",
    parameters: Record<string, unknown> = {},
    o: { scope?: string; format?: string; enrollment?: string | null; org?: Org } = {},
  ) =>
    as<{ export_id: string; status: string; created: boolean }>(
      who,
      "SELECT * FROM app.request_report_export($1, $2, $3, $4, $5::jsonb, $6)",
      [
        (o.org ?? people[who].org).id,
        o.scope ?? (type === "my_report" ? "own" : "organization"),
        type,
        o.format ?? (type === "evidence_pack" ? "zip" : "csv"),
        JSON.stringify(parameters),
        o.enrollment ?? null,
      ],
      o.org,
    );
  let nonce = 0;
  /** A new queued export (unique filters, so never a duplicate). */
  const queued = async (who = "coord", type = "learners") =>
    (await request(who, type, { sort: "learner_asc", page: ++nonce }))[0].export_id;
  const claim = async (id: string | null, types: string[] = [...STAFF_TYPES, "my_report"]) =>
    (
      await worker("SELECT * FROM app.claim_report_export($1::report_export_type[], $2)", [
        types,
        id,
      ])
    )[0] as
      | {
          export_id: string;
          claim_token: string;
          attempt: number;
          requester_role: string;
          requested_by_user_id: string;
          organization_id: string;
          parameters: Record<string, unknown>;
        }
      | undefined;
  const complete = async (id: string, token: string, size = 1000, rows = 10) =>
    (
      await worker("SELECT * FROM app.complete_report_export($1, $2, $3, $4, $5)", [
        id,
        token,
        rows,
        size,
        SHA,
      ])
    )[0] as { status: string; storage_key: string | null; expires_at: Date | null } | undefined;
  const fail = async (id: string, token: string, code: string) =>
    (await worker("SELECT * FROM app.fail_report_export($1, $2, $3)", [id, token, code]))[0] as
      { status: string; attempts: number; next_attempt_at: Date | null } | undefined;
  const row = async (id: string) =>
    (await q("SELECT * FROM report_exports WHERE id = $1", [id])).rows[0] as Record<
      string,
      unknown
    >;
  const audits = async (id: string) =>
    (
      await q(
        "SELECT action, actor_user_id, organization_id, details FROM audit_events WHERE target_type = 'report_export' AND target_id = $1 ORDER BY created_at, action",
        [id],
      )
    ).rows as {
      action: string;
      actor_user_id: string | null;
      organization_id: string;
      details: Record<string, unknown>;
    }[];
  /** Moves timestamps (the guard trigger is off for this one statement). */
  const shift = (id: string, set: string) =>
    replica(() => q(`UPDATE report_exports SET ${set} WHERE id = $1`, [id]));
  /** A ready export (request -> claim -> complete). */
  async function ready(who = "coord", size = 1000) {
    const id = await queued(who);
    const c = await claim(id);
    const done = await complete(id, c!.claim_token, size);
    expect(done?.status).toBe("ready");
    return { id, key: done!.storage_key! };
  }
  /** Finish every active export of the organization (limits start from zero). */
  async function settle(org: Org = A) {
    await replica(() =>
      q(
        `UPDATE report_exports SET status = 'failed', failure_code = 'internal', completed_at = now(),
                claim_token = NULL, next_attempt_at = NULL
          WHERE organization_id = $1 AND status IN ('queued', 'running')`,
        [org.id],
      ),
    );
  }
  async function expectError(p: Promise<unknown>, code: string, detail?: string) {
    const error = await p.then(
      () => null,
      (e: { code?: string; detail?: string }) => e,
    );
    expect(error, `expected ${code}`).not.toBeNull();
    expect(error!.code).toBe(code);
    if (detail) expect(error!.detail).toBe(detail);
  }
  async function waitUntilBlocked(pid: number) {
    for (let i = 0; i < 200; i++) {
      const { rows } = await q("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [
        pid,
      ]);
      if (rows[0]?.wait_event_type === "Lock") return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("the second connection never blocked");
  }
  async function session(who: string) {
    const c = await app.connect();
    const pid = (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
      [people[who].id, people[who].org.id],
    );
    return { c, pid };
  }

  beforeAll(async () => {
    releaseLock = await acquireExportJobLock();
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    app = new pg.Pool({ connectionString: TEST_DB.app, max: 6 });
    // Left over from an interrupted run of an export test file (only these files create exports).
    await q("DELETE FROM report_exports");

    for (const [org, who] of [
      [A, "owner"],
      [B, "ownerB"],
    ] as const) {
      await addPerson(who, null, org);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T126 ${org.slug}`, people[who].id],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, people[who].id],
      );
      people[who].role = "owner";
    }
    await addPerson("admin", "admin", A);
    await addPerson("coord", "coordinator", A);
    await addPerson("coord2", "coordinator", A);
    await addPerson("coord3", "coordinator", A);
    await addPerson("assessor", "assessor", A);
    await addPerson("learner", "learner", A);
    await addPerson("coordB", "coordinator", B);
    await addPerson("outsider", null, A);

    const program = randomUUID();
    const cohort = randomUUID();
    await q(
      "INSERT INTO programs (id, organization_id, name, status) VALUES ($1,$2,'T126 Program','active')",
      [program, A.id],
    );
    enrollmentA = randomUUID();
    await replica(async () => {
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'K','2026-01-01','2026-12-31','active')`,
        [cohort, A.id, program],
      );
      await q(
        "INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1,$2,$3,$4)",
        [enrollmentA, A.id, cohort, people.learner.id],
      );
    });
  }, 60_000);

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t126-${run}-%`]);
    await admin.end();
    await app.end();
    await releaseLock();
  });

  // ================================================================== security
  describe("migration 0036: table and function security", () => {
    it("the app role has no privileges on report_exports (forced RLS, functions only)", async () => {
      const { rows } = await q(
        `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
                has_table_privilege('credentialtrack_app', 'public.report_exports', 'SELECT') AS s,
                has_table_privilege('credentialtrack_app', 'public.report_exports', 'INSERT') AS i,
                has_table_privilege('credentialtrack_app', 'public.report_exports', 'UPDATE') AS u,
                has_table_privilege('credentialtrack_app', 'public.report_exports', 'DELETE') AS d
           FROM pg_class c WHERE c.oid = 'public.report_exports'::regclass`,
      );
      expect(rows[0]).toEqual({ rls: true, forced: true, s: false, i: false, u: false, d: false });
      await expectError(as("coord", "SELECT * FROM report_exports"), "42501");
      await expectError(as("coord", "UPDATE report_exports SET status = 'ready'"), "42501");
    });

    it("every function is SECURITY DEFINER, owned by the helper role, with a fixed search_path", async () => {
      const { rows } = await q(
        `SELECT p.proname AS name, p.prosecdef AS definer, p.proowner::regrole::text AS owner,
                p.proconfig AS config,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app,
                COALESCE(p.proacl::text ~ '[{,]=X/', false) AS public_exec
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app'
            AND (p.proname LIKE '%report_export%' OR p.proname IN ('lock_report_exports', 'confirm_export_deleted'))
          ORDER BY p.proname`,
      );
      const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
      for (const r of rows) {
        expect(r.definer, r.name).toBe(true);
        expect(r.owner, r.name).toBe("credentialtrack_rls");
        expect(r.config, r.name).toEqual(["search_path=pg_catalog"]);
        expect(r.public_exec, r.name).toBe(false);
      }
      const callable = rows
        .filter((r) => r.app)
        .map((r) => r.name)
        .sort();
      expect(callable).toEqual([
        "claim_report_export",
        "complete_report_export",
        "confirm_export_deleted",
        "expire_report_exports",
        "fail_report_export",
        "my_report_exports",
        "org_report_exports",
        "request_report_export",
      ]);
      // Internal helpers: not callable by the app role. report_export_download (0036) records
      // "downloaded" for an issued key: since 0039 (Stage 12.9) the app role cannot call it -
      // downloads go through app.authorize_export_download + app.record_export_download_link.
      for (const helper of [
        "report_export_download",
        "report_export_download_reason",
        "report_export_requester_allowed",
        "report_export_safe_filters",
        "lock_report_exports",
        "report_export_storage_used",
        "report_export_mark_failed",
        "report_exports_guard",
      ]) {
        expect(byName[helper]?.app, helper).toBe(false);
      }
    });
  });

  // ================================================================== request
  describe("request_report_export", () => {
    it("owner, admin and coordinator can request; the export belongs to the session user", async () => {
      for (const who of ["owner", "admin", "coord"]) {
        await settle();
        const [r] = await request(who, "certificates", { status: "valid", page: ++nonce });
        expect(r).toMatchObject({ status: "queued", created: true });
        const stored = await row(r.export_id);
        expect(stored).toMatchObject({
          organization_id: A.id,
          requested_by_user_id: people[who].id,
          scope: "organization",
          report_type: "certificates",
          format: "csv",
          status: "queued",
          attempts: 0,
          max_attempts: 3,
          storage_key: null,
        });
      }
      await settle();
    });

    it("the audit event has safe filters only: ids and enums, free text as a flag", async () => {
      const program = randomUUID();
      const [r] = await request("coord", "learners", {
        program,
        eligibility: "eligible",
        learner: "Zed Secretname",
        sort: "learner_asc",
        page: 1,
        hacked: "drop table",
      });
      const [event] = await audits(r.export_id);
      expect(event).toMatchObject({
        action: "report.export_requested",
        actor_user_id: people.coord.id,
        organization_id: A.id,
      });
      expect(event.details).toEqual({
        report: "learners",
        format: "csv",
        scope: "organization",
        filters: {
          program,
          eligibility: "eligible",
          learnerFilter: true,
          sort: "learner_asc",
          pageFilter: true,
          hackedFilter: true,
        },
      });
      expect(JSON.stringify(event)).not.toMatch(/Zed|Secretname|drop table/);
      await settle();
    });

    it("assessors and learners cannot request staff exports; learners only their own report", async () => {
      await expectError(request("assessor", "learners"), "42501");
      await expectError(request("learner", "cohorts"), "42501");
      const [own] = await request("learner", "my_report");
      expect(own).toMatchObject({ status: "queued", created: true });
      expect(await row(own.export_id)).toMatchObject({
        scope: "own",
        requested_by_user_id: people.learner.id,
      });
      await expectError(request("coord", "my_report"), "42501");
      await expectError(request("assessor", "my_report"), "42501");
      await settle();
    });

    it("another organization or no session: nothing (cross-tenant ids return no rows)", async () => {
      // B's coordinator naming A's organization while the session is B.
      expect(
        await request("coordB", "learners", {}, { org: B, scope: "organization" }).then(() => "ok"),
      ).toBe("ok");
      const other = await as(
        "coordB",
        "SELECT * FROM app.request_report_export($1, 'organization', 'learners', 'csv', '{}'::jsonb)",
        [A.id],
      );
      expect(other).toEqual([]);
      expect(
        await worker(
          "SELECT * FROM app.request_report_export($1, 'organization', 'learners', 'csv', '{}'::jsonb)",
          [A.id],
        ),
      ).toEqual([]);
      // A non-member of the organization (session org set, but no membership): refused.
      await expectError(request("outsider", "learners"), "42501");
      await settle(B);
    });

    it("invalid requests are refused (22023)", async () => {
      await expectError(request("coord", "learners", {}, { format: "zip" }), "22023");
      await expectError(request("coord", "evidence_pack", {}, { scope: "organization" }), "22023");
      await expectError(request("coord", "learners", {}, { enrollment: enrollmentA }), "22023");
      await expectError(request("coord", "learners", { nested: { a: 1 } }), "22023");
      await expectError(request("coord", "learners", { list: [1, 2] }), "22023");
      await expectError(request("coord", "learners", { "bad key": "x" }), "22023");
      await expectError(request("coord", "learners", { learner: "line\nbreak" }), "22023");
      await expectError(request("coord", "learners", { learner: "x".repeat(101) }), "22023");
      const big = Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`k${i}`, "y".repeat(90)]),
      );
      await expectError(request("coord", "learners", big), "22023");
    });

    it("an evidence pack must name an enrollment of the organization (own: the learner's own)", async () => {
      const [pack] = await request(
        "coord",
        "evidence_pack",
        {},
        { scope: "organization", enrollment: enrollmentA },
      );
      expect(pack.created).toBe(true);
      expect(
        await request(
          "coord",
          "evidence_pack",
          {},
          { scope: "organization", enrollment: randomUUID() },
        ),
      ).toEqual([]);
      const [own] = await request(
        "learner",
        "evidence_pack",
        {},
        { scope: "own", enrollment: enrollmentA },
      );
      expect(own.created).toBe(true);
      await settle();
    });

    it("an identical active request returns the existing export; a finished one does not", async () => {
      const filters = { program: randomUUID(), sort: "learner_asc" };
      const [first] = await request("coord", "learners", filters);
      const [again] = await request("coord", "learners", {
        sort: "learner_asc",
        program: filters.program,
      });
      expect(again).toMatchObject({ export_id: first.export_id, created: false });
      expect(
        (await audits(first.export_id)).filter((a) => a.action === "report.export_requested"),
      ).toHaveLength(1);
      // A different user with the same filters: a different export.
      const [other] = await request("admin", "learners", filters);
      expect(other.export_id).not.toBe(first.export_id);
      await settle();
      const [later] = await request("coord", "learners", filters);
      expect(later.created).toBe(true);
      expect(later.export_id).not.toBe(first.export_id);
      await settle();
    });

    it("limits: 2 active exports per user, 5 per organization (queued + running)", async () => {
      await settle();
      await queued("coord");
      const running = await queued("coord");
      await claim(running);
      await expectError(queued("coord"), "53400", "user_limit");
      await queued("coord2");
      await queued("coord2");
      await queued("admin");
      // 5 active in the organization: anyone else is refused.
      await expectError(queued("owner"), "53400", "organization_limit");
      // B is not affected by A's jobs.
      expect((await request("coordB", "learners", { page: ++nonce }))[0].created).toBe(true);
      await settle();
      await settle(B);
    });

    it("simultaneous requests cannot pass the user limit (separate connections)", async () => {
      await settle();
      await queued("coord");
      const one = await session("coord");
      const two = await session("coord");
      const call = (c: pg.PoolClient, page: number) =>
        c.query(
          "SELECT * FROM app.request_report_export($1, 'organization', 'learners', 'csv', $2::jsonb)",
          [A.id, JSON.stringify({ page })],
        );
      try {
        await call(one.c, ++nonce); // 2nd active: allowed; holds the organization lock
        const second = call(two.c, ++nonce).then(
          () => null,
          (e: { code: string; detail: string }) => e,
        );
        await waitUntilBlocked(two.pid);
        await one.c.query("COMMIT");
        const error = await second;
        expect(error).toMatchObject({ code: "53400", detail: "user_limit" });
        await two.c.query("ROLLBACK");
      } finally {
        one.c.release();
        two.c.release();
      }
      const { rows } = await q(
        "SELECT count(*)::int AS n FROM report_exports WHERE requested_by_user_id = $1 AND status IN ('queued','running')",
        [people.coord.id],
      );
      expect(rows[0].n).toBe(2);
      await settle();
    });

    it("simultaneous identical requests create ONE export", async () => {
      const one = await session("coord");
      const two = await session("coord");
      const filters = JSON.stringify({ program: randomUUID() });
      const call = (c: pg.PoolClient) =>
        c.query(
          "SELECT * FROM app.request_report_export($1, 'organization', 'learners', 'csv', $2::jsonb)",
          [A.id, filters],
        );
      try {
        const a = (await call(one.c)).rows[0];
        const b = call(two.c);
        await waitUntilBlocked(two.pid);
        await one.c.query("COMMIT");
        const second = (await b).rows[0];
        await two.c.query("COMMIT");
        expect(a.created).toBe(true);
        expect(second).toMatchObject({ export_id: a.export_id, created: false });
      } finally {
        one.c.release();
        two.c.release();
      }
      await settle();
    });

    it("storage limit: a full organization (500 MB of stored files) cannot request more", async () => {
      await settle();
      const ids: string[] = [];
      for (let i = 0; i < 20; i++) ids.push((await ready("coord", 25 * MB)).id); // 500 MB
      await expectError(queued("coord"), "53400", "storage_limit");
      // An expired file still counts until it is deleted; a deleted one does not.
      await shift(ids[0], "status = 'expired'");
      await expectError(queued("coord"), "53400", "storage_limit");
      await replica(() =>
        q("UPDATE report_exports SET file_deleted_at = now() WHERE id = $1", [ids[0]]),
      );
      expect(await queued("coord")).toBeTruthy();
      await settle();
      await replica(() =>
        q(
          "UPDATE report_exports SET status = 'expired', file_deleted_at = now() WHERE id = ANY($1) AND file_deleted_at IS NULL",
          [ids],
        ),
      );
    }, 60_000);
  });

  // ================================================================== claim
  describe("claim_report_export", () => {
    it("claims one job as running with a new token; the requester's current role comes along", async () => {
      await settle();
      const id = await queued("coord");
      const c = await claim(id);
      expect(c).toMatchObject({
        export_id: id,
        attempt: 1,
        requester_role: "coordinator",
        requested_by_user_id: people.coord.id,
        organization_id: A.id,
      });
      expect(c!.claim_token).toMatch(/^[0-9a-f-]{36}$/);
      expect(c!.parameters).toMatchObject({ sort: "learner_asc" });
      const stored = await row(id);
      expect(stored).toMatchObject({ status: "running", attempts: 1, claim_token: c!.claim_token });
      expect(stored.started_at).not.toBeNull();
      expect((await audits(id)).map((a) => [a.action, a.details])).toContainEqual([
        "report.export_started",
        { attempt: 1 },
      ]);
      // Claimed: nobody else gets it.
      expect(await claim(id)).toBeUndefined();
      await settle();
    });

    it("only the types the worker can build; the worker must name them", async () => {
      const id = await queued("coord", "cohorts");
      expect(await claim(id, ["learners"])).toBeUndefined();
      expect((await claim(id, ["cohorts"]))?.export_id).toBe(id);
      await expectError(claim(null, []), "22023");
      await settle();
    });

    it("two workers at the same time never get the same job (SKIP LOCKED)", async () => {
      await settle();
      const first = await queued("coord");
      const second = await queued("coord2");
      const one = await app.connect();
      const two = await app.connect();
      try {
        await one.query("BEGIN");
        await two.query("BEGIN");
        const sql = "SELECT export_id FROM app.claim_report_export($1::report_export_type[])";
        const a = (await one.query(sql, [STAFF_TYPES])).rows[0]?.export_id;
        const b = (await two.query(sql, [STAFF_TYPES])).rows[0]?.export_id;
        expect(a).toBe(first); // oldest first
        expect(b).toBe(second); // the locked one is skipped
        const c = (await two.query(sql, [STAFF_TYPES])).rows[0];
        expect(c).toBeUndefined(); // nothing else due
        await one.query("COMMIT");
        await two.query("COMMIT");
      } finally {
        one.release();
        two.release();
      }
      await settle();
    });

    it("a retried job waits for next_attempt_at", async () => {
      const id = await queued("coord");
      const c = await claim(id);
      const retry = await fail(id, c!.claim_token, "storage_unavailable");
      expect(retry?.status).toBe("queued");
      expect(await claim(id)).toBeUndefined(); // not due yet
      await shift(id, "next_attempt_at = now() - interval '1 second'");
      expect((await claim(id))?.attempt).toBe(2);
      await settle();
    });

    it("an abandoned job is taken over after the 10-minute lease; the old worker is locked out", async () => {
      const id = await queued("coord");
      const old = await claim(id);
      expect(await claim(id)).toBeUndefined(); // lease still valid
      await shift(id, "claimed_at = now() - interval '11 minutes'");
      // Lease expired but not yet taken over: the old worker can no longer finish.
      expect(await complete(id, old!.claim_token)).toBeUndefined();
      expect(await fail(id, old!.claim_token, "internal")).toBeUndefined();
      const fresh = await claim(id);
      expect(fresh).toMatchObject({ attempt: 2 });
      expect(fresh!.claim_token).not.toBe(old!.claim_token);
      // The stale worker's late result changes nothing.
      expect(await complete(id, old!.claim_token)).toBeUndefined();
      expect(await fail(id, old!.claim_token, "internal")).toBeUndefined();
      expect((await row(id)).claim_token).toBe(fresh!.claim_token);
      expect((await complete(id, fresh!.claim_token))?.status).toBe("ready");
    });

    it("after the last attempt an abandoned job fails as stale; old queued jobs too", async () => {
      await settle();
      const id = await queued("coord");
      await claim(id);
      for (const attempt of [2, 3]) {
        await shift(id, "claimed_at = now() - interval '11 minutes'");
        expect((await claim(id))?.attempt).toBe(attempt);
      }
      await shift(id, "claimed_at = now() - interval '11 minutes'");
      expect(await claim(id)).toBeUndefined();
      expect(await row(id)).toMatchObject({ status: "failed", failure_code: "stale", attempts: 3 });

      const old = await queued("coord");
      await shift(old, "created_at = now() - interval '25 hours'");
      expect(await claim(old)).toBeUndefined();
      expect(await row(old)).toMatchObject({
        status: "failed",
        failure_code: "stale",
        attempts: 0,
      });
      const failed = (await audits(old)).find((a) => a.action === "report.export_failed");
      expect(failed?.details).toEqual({ code: "stale", attempt: 0 });
    });

    it("a requester who lost the role: permission_lost (the job is not built)", async () => {
      await settle();
      const id = await queued("coord3");
      await replica(() =>
        q(
          "UPDATE memberships SET status = 'disabled' WHERE organization_id = $1 AND user_id = $2",
          [A.id, people.coord3.id],
        ),
      );
      try {
        expect(await claim(id)).toBeUndefined();
        expect(await row(id)).toMatchObject({ status: "failed", failure_code: "permission_lost" });
      } finally {
        await replica(() =>
          q(
            "UPDATE memberships SET status = 'active' WHERE organization_id = $1 AND user_id = $2",
            [A.id, people.coord3.id],
          ),
        );
      }
    });
  });

  // ================================================================== complete / fail
  describe("complete_report_export and fail_report_export", () => {
    it("complete: ready, a database-generated key, expiry 7 days after completion", async () => {
      await settle();
      const id = await queued("coord");
      const c = await claim(id);
      const done = await complete(id, c!.claim_token, 4321, 17);
      expect(done!.status).toBe("ready");
      expect(done!.storage_key).toMatch(
        new RegExp(`^${A.id}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`),
      );
      const stored = await row(id);
      expect(stored).toMatchObject({
        status: "ready",
        row_count: 17,
        size_bytes: 4321,
        sha256: SHA,
        claim_token: null,
      });
      expect((stored.expires_at as Date).getTime() - (stored.completed_at as Date).getTime()).toBe(
        7 * 86_400_000,
      );
      const event = (await audits(id)).find((a) => a.action === "report.export_completed");
      expect(event?.details).toEqual({ report: "learners", format: "csv", rows: 17, bytes: 4321 });
      // Completing again (duplicate) changes nothing.
      expect(await complete(id, c!.claim_token, 1, 1)).toBeUndefined();
      expect(await row(id)).toMatchObject({
        row_count: 17,
        size_bytes: 4321,
        storage_key: done!.storage_key,
      });
      expect((await audits(id)).filter((a) => a.action === "report.export_completed")).toHaveLength(
        1,
      );
    });

    it("complete refuses impossible values (22023) and a wrong token", async () => {
      const id = await queued("coord");
      const c = await claim(id);
      await expectError(complete(id, c!.claim_token, 0), "22023"); // empty file
      await expectError(complete(id, c!.claim_token, 26214401), "22023"); // > 25 MB
      await expectError(complete(id, c!.claim_token, 10, 100_001), "22023"); // too many rows
      await expectError(
        worker("SELECT * FROM app.complete_report_export($1,$2,1,1,'nothex')", [
          id,
          c!.claim_token,
        ]),
        "22023",
      );
      expect(await complete(id, randomUUID())).toBeUndefined();
      expect((await row(id)).status).toBe("running");
      await settle();
    });

    it("temporary failures are retried: 1 minute, then 5 minutes, then final", async () => {
      await settle();
      const id = await queued("coord");
      let c = await claim(id);
      const first = await fail(id, c!.claim_token, "storage_unavailable");
      expect(first).toMatchObject({ status: "queued", attempts: 1 });
      const r1 = await row(id);
      expect(r1).toMatchObject({ status: "queued", claim_token: null, claimed_at: null });
      const delay1 = (first!.next_attempt_at!.getTime() - Date.now()) / 1000;
      expect(delay1).toBeGreaterThan(30);
      expect(delay1).toBeLessThanOrEqual(61);

      await shift(id, "next_attempt_at = now()");
      c = await claim(id);
      const second = await fail(id, c!.claim_token, "database_unavailable");
      expect(second).toMatchObject({ status: "queued", attempts: 2 });
      const delay2 = (second!.next_attempt_at!.getTime() - Date.now()) / 1000;
      expect(delay2).toBeGreaterThan(240);
      expect(delay2).toBeLessThanOrEqual(301);

      await shift(id, "next_attempt_at = now()");
      c = await claim(id);
      expect(c!.attempt).toBe(3);
      expect(await fail(id, c!.claim_token, "storage_unavailable")).toMatchObject({
        status: "failed",
        attempts: 3,
      });
      expect(await row(id)).toMatchObject({
        status: "failed",
        failure_code: "storage_unavailable",
        attempts: 3,
      });
      const failures = (await audits(id)).filter((a) => a.action === "report.export_failed");
      expect(failures.map((a) => a.details)).toEqual([{ code: "storage_unavailable", attempt: 3 }]);
      // Final: never claimed again.
      expect(await claim(id)).toBeUndefined();
    });

    it("permanent failures are final at once; unknown or system codes are refused", async () => {
      for (const code of [
        "internal",
        "permission_lost",
        "too_many_rows",
        "too_large",
        "timeout",
        "unsupported",
      ]) {
        await settle();
        const id = await queued("coord");
        const c = await claim(id);
        expect(await fail(id, c!.claim_token, code)).toMatchObject({
          status: "failed",
          attempts: 1,
        });
        expect(await row(id)).toMatchObject({ status: "failed", failure_code: code });
      }
      const id = await queued("coord");
      const c = await claim(id);
      await expectError(fail(id, c!.claim_token, "stale"), "22023");
      await expectError(fail(id, c!.claim_token, "storage_limit"), "22023");
      await expectError(fail(id, c!.claim_token, "Error: connection to 10.0.0.1 failed"), "22023");
      await settle();
    });

    it("the storage limit is checked again when the file is recorded - also by two workers at once", async () => {
      await settle();
      await replica(() =>
        q(
          "UPDATE report_exports SET status = 'expired', file_deleted_at = now() WHERE organization_id = $1 AND status IN ('ready', 'expired') AND file_deleted_at IS NULL",
          [A.id],
        ),
      );
      const used = (await q("SELECT app.report_export_storage_used($1) AS n", [A.id])).rows[0].n;
      expect(Number(used)).toBe(0);
      for (let i = 0; i < 19; i++) await ready("coord", 25 * MB); // 475 MB
      const x = await queued("coord");
      const y = await queued("coord2");
      const cx = await claim(x);
      const cy = await claim(y);
      const one = await app.connect();
      const two = await app.connect();
      try {
        const pid = (await two.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        await one.query("BEGIN");
        await two.query("BEGIN");
        const sql = "SELECT status, storage_key FROM app.complete_report_export($1,$2,1,$3,$4)";
        const a = (await one.query(sql, [x, cx!.claim_token, 20 * MB, SHA])).rows[0];
        expect(a.status).toBe("ready"); // 495 MB
        const b = two.query(sql, [y, cy!.claim_token, 20 * MB, SHA]);
        await waitUntilBlocked(pid);
        await one.query("COMMIT");
        const second = (await b).rows[0];
        await two.query("COMMIT");
        expect(second).toEqual({ status: "failed", storage_key: null }); // 515 MB > 500 MB
      } finally {
        one.release();
        two.release();
      }
      expect(await row(y)).toMatchObject({
        status: "failed",
        failure_code: "storage_limit",
        storage_key: null,
      });
      await replica(() =>
        q(
          "UPDATE report_exports SET status = 'expired', file_deleted_at = now() WHERE organization_id = $1 AND status = 'ready'",
          [A.id],
        ),
      );
    }, 60_000);
  });

  // ================================================================== guard
  describe("the lifecycle guard (every role, also the superuser)", () => {
    it("refuses invalid transitions and changes to the request", async () => {
      const r = await ready("coord");
      const failed = await queued("coord");
      const c = await claim(failed);
      await fail(failed, c!.claim_token, "internal");
      const tries: [string, string, string][] = [
        [failed, "status = 'queued', failure_code = NULL, completed_at = NULL", "failed -> queued"],
        [r.id, "status = 'running', claim_token = gen_random_uuid()", "ready -> running"],
        [r.id, 'parameters = \'{"program":"x"}\'', "parameters"],
        [r.id, "organization_id = '" + B.id + "'", "organization"],
        [r.id, "requested_by_user_id = '" + people.admin.id + "'", "requester"],
        [r.id, "report_type = 'cohorts'", "type"],
      ];
      for (const [id, set, label] of tries) {
        await expectError(q(`UPDATE report_exports SET ${set} WHERE id = $1`, [id]), "23514").catch(
          (e) => {
            throw new Error(`${label}: ${e}`);
          },
        );
      }
      await shift(r.id, "status = 'expired'");
      await expectError(
        q("UPDATE report_exports SET status = 'ready' WHERE id = $1", [r.id]),
        "23514",
      );
      await expectError(
        q(
          `INSERT INTO report_exports (organization_id, requested_by_user_id, scope, report_type, format,
                                       request_hash, status)
           VALUES ($1,$2,'organization','learners','csv',$3,'running')`,
          [A.id, people.coord.id, SHA],
        ),
        "23514",
      );
      await settle();
    });

    it("a deleted user's id becomes NULL on their exports (the only allowed change to the request)", async () => {
      await addPerson("leaver", "coordinator", A);
      const id = await queued("leaver");
      await settle();
      await q("DELETE FROM memberships WHERE user_id = $1", [people.leaver.id]).catch(
        () => undefined,
      );
      await replica(() => q("DELETE FROM memberships WHERE user_id = $1", [people.leaver.id]));
      await q("DELETE FROM users WHERE id = $1", [people.leaver.id]);
      expect(await row(id)).toMatchObject({ requested_by_user_id: null, status: "failed" });
    });
  });

  // ================================================================== download
  describe("export downloads - authorize_export_download / record_export_download_link (the requester only - R2; 0039)", () => {
    const authorize = (who: string, id: string, org?: Org) =>
      as<{ outcome: string; reason: string | null; storage_key: string | null }>(
        who,
        "SELECT * FROM app.authorize_export_download($1, $2)",
        [(org ?? people[who].org).id, id],
        org,
      );
    const recordLink = async (who: string, id: string, expires: Date) =>
      (
        await as<{ ok: boolean }>(who, "SELECT app.record_export_download_link($1, $2, $3) AS ok", [
          people[who].org.id,
          id,
          expires,
        ])
      )[0].ok;
    const inMinutes = (m: number) => new Date(Date.now() + m * 60_000);

    it("the requester gets the key of a ready export (no audit yet); the issued link is recorded", async () => {
      const r = await ready("coord");
      const [d] = await as("coord", "SELECT * FROM app.authorize_export_download($1, $2)", [
        A.id,
        r.id,
      ]);
      expect(d).toMatchObject({
        outcome: "allowed",
        reason: null,
        storage_key: r.key,
        report_type: "learners",
        format: "csv",
      });
      expect((await audits(r.id)).map((a) => a.action)).not.toContain(
        "report.export_download_link_issued",
      );
      expect(await recordLink("coord", r.id, inMinutes(5))).toBe(true);
      const event = (await audits(r.id)).find(
        (a) => a.action === "report.export_download_link_issued",
      );
      expect(event).toMatchObject({
        actor_user_id: people.coord.id,
        organization_id: A.id,
        details: { report: "learners", format: "csv" },
      });
      expect(Object.keys(event!.details).sort()).toEqual(["format", "linkExpiresAt", "report"]);
      // Nothing is ever recorded as "downloaded" any more.
      expect((await audits(r.id)).map((a) => a.action)).not.toContain("report.export_downloaded");
    });

    it("anyone else is refused without a key - owners and admins too; other organizations see nothing", async () => {
      const r = await ready("coord");
      for (const who of ["owner", "admin", "coord2", "assessor", "learner"]) {
        const [d] = await authorize(who, r.id);
        expect(d, who).toMatchObject({
          outcome: "denied",
          reason: "not_requester",
          storage_key: null,
        });
        expect(await recordLink(who, r.id, inMinutes(5)), who).toBe(false);
      }
      // Another organization's session: an unknown id in ITS organization ("not_found", audited
      // there, nothing about A) - and asking about A from B's session returns nothing at all.
      expect(await authorize("coordB", r.id)).toMatchObject([
        { outcome: "denied", reason: "not_found", storage_key: null },
      ]);
      expect(
        await as("coordB", "SELECT * FROM app.authorize_export_download($1, $2)", [A.id, r.id]),
      ).toEqual([]);
      const denied = (await audits(r.id)).filter(
        (a) => a.action === "report.export_download_denied",
      );
      expect(denied.filter((a) => a.organization_id === A.id).map((a) => a.details)).toEqual(
        Array(10).fill({ reason: "not_requester" }),
      );
      expect(denied.filter((a) => a.organization_id === B.id).map((a) => a.details)).toEqual([
        { reason: "not_found" },
      ]);
      expect(JSON.stringify(denied)).not.toContain(r.key);
      expect((await audits(r.id)).map((a) => a.action)).not.toContain(
        "report.export_download_link_issued",
      );
    });

    it("not ready, expired (even before clean-up) and a role that no longer permits it are refused", async () => {
      await settle();
      const pending = await queued("coord");
      const [p] = await authorize("coord", pending);
      expect(p).toMatchObject({ outcome: "denied", reason: "not_ready", storage_key: null });

      const old = await ready("coord");
      await shift(
        old.id,
        "completed_at = completed_at - interval '8 days', expires_at = expires_at - interval '8 days', started_at = started_at - interval '8 days'",
      );
      expect((await row(old.id)).status).toBe("ready"); // clean-up has not run
      const [e] = await authorize("coord", old.id);
      expect(e).toMatchObject({ outcome: "denied", reason: "expired", storage_key: null });

      const mine = await ready("coord3");
      await replica(() =>
        q("UPDATE memberships SET role = 'assessor' WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          people.coord3.id,
        ]),
      );
      try {
        const [l] = await authorize("coord3", mine.id);
        expect(l).toMatchObject({
          outcome: "denied",
          reason: "role_not_permitted",
          storage_key: null,
        });
      } finally {
        await replica(() =>
          q(
            "UPDATE memberships SET role = 'coordinator' WHERE organization_id = $1 AND user_id = $2",
            [A.id, people.coord3.id],
          ),
        );
      }
      await settle();
    });

    it("the link may not outlive the export nor last more than 5 minutes", async () => {
      const r = await ready("coord");
      const expires = (await row(r.id)).expires_at as Date;
      expect(await recordLink("coord", r.id, new Date(expires.getTime() + 1000))).toBe(false);
      expect(await recordLink("coord", r.id, inMinutes(6))).toBe(false);
      expect(await recordLink("coord", r.id, new Date(Date.now() - 1000))).toBe(false);
      expect(
        (await audits(r.id))
          .filter((a) => a.action === "report.export_download_denied")
          .map((a) => a.details),
      ).toEqual(Array(3).fill({ reason: "expired" }));
      expect(await recordLink("coord", r.id, inMinutes(5))).toBe(true);
      await expectError(
        as("coord", "SELECT app.record_export_download_link($1, $2, NULL)", [A.id, r.id]),
        "22023",
      );
    });
  });

  // ================================================================== lists
  describe("my_report_exports and org_report_exports", () => {
    it("my list: only the caller's own exports, safe columns, paging with the database total", async () => {
      const mine = await as<Record<string, unknown>>(
        "coord2",
        "SELECT * FROM app.my_report_exports($1, 100, 0)",
        [A.id],
      );
      expect(mine.length).toBeGreaterThan(0);
      const ids = new Set(mine.map((r) => r.export_id));
      const { rows } = await q(
        "SELECT id, requested_by_user_id FROM report_exports WHERE id = ANY($1)",
        [[...ids]],
      );
      expect(rows.every((r) => r.requested_by_user_id === people.coord2.id)).toBe(true);
      expect(Object.keys(mine[0]).sort()).toEqual(
        [
          "attempts",
          "completed_at",
          "created_at",
          "downloadable",
          "expires_at",
          "export_id",
          "failure_code",
          "format",
          "max_attempts",
          "next_attempt_at",
          "report_type",
          "row_count",
          "scope",
          "sha256",
          "size_bytes",
          "started_at",
          "status",
          "total_count",
        ].sort(),
      );
      const page = await as<Record<string, unknown>>(
        "coord2",
        "SELECT * FROM app.my_report_exports($1, 2, 0)",
        [A.id],
      );
      expect(page).toHaveLength(2);
      expect(Number(page[0].total_count)).toBe(mine.length);
      await expectError(
        as("coord2", "SELECT * FROM app.my_report_exports($1, 101, 0)", [A.id]),
        "22023",
      );
      await expectError(
        as("coord2", "SELECT * FROM app.my_report_exports($1, 10, -1)", [A.id]),
        "22023",
      );
      expect(
        await as("outsider", "SELECT * FROM app.my_report_exports($1, 10, 0)", [A.id]),
      ).toEqual([]);
      expect(await as("coordB", "SELECT * FROM app.my_report_exports($1, 10, 0)", [A.id])).toEqual(
        [],
      );
    });

    it("my list shows expired and downloadable correctly (expired before clean-up)", async () => {
      const fresh = await ready("admin");
      const old = await ready("admin");
      await shift(
        old.id,
        "completed_at = completed_at - interval '8 days', expires_at = expires_at - interval '8 days', started_at = started_at - interval '8 days'",
      );
      const list = await as<Record<string, unknown>>(
        "admin",
        "SELECT * FROM app.my_report_exports($1, 100, 0)",
        [A.id],
      );
      const by = Object.fromEntries(list.map((r) => [r.export_id, r]));
      expect(by[fresh.id]).toMatchObject({ status: "ready", downloadable: true });
      expect(by[old.id]).toMatchObject({ status: "expired", downloadable: false });
    });

    it("organization list: owners and admins see every export's metadata; others are refused", async () => {
      for (const who of ["owner", "admin"]) {
        const list = await as<Record<string, unknown>>(
          who,
          "SELECT * FROM app.org_report_exports($1, 100, 0)",
          [A.id],
        );
        expect(list.some((r) => r.requested_by_name === "T126 coord")).toBe(true);
        expect(Object.keys(list[0])).not.toContain("storage_key");
        expect(Object.keys(list[0])).not.toContain("parameters");
        expect(list.some((r) => r.requested_by_me === true)).toBe(
          who === "admin" || list.some((x) => x.requested_by_me),
        );
      }
      for (const who of ["coord", "assessor", "learner"]) {
        await expectError(
          as(who, "SELECT * FROM app.org_report_exports($1, 10, 0)", [A.id]),
          "42501",
        );
      }
      expect(await as("ownerB", "SELECT * FROM app.org_report_exports($1, 10, 0)", [A.id])).toEqual(
        [],
      );
      const bList = await as<Record<string, unknown>>(
        "ownerB",
        "SELECT * FROM app.org_report_exports($1, 100, 0)",
        [B.id],
      );
      const { rows } = await q("SELECT id FROM report_exports WHERE organization_id = $1", [A.id]);
      const aIds = new Set(rows.map((r) => r.id));
      expect(bList.some((r) => aIds.has(r.export_id))).toBe(false);
    });
  });

  // ================================================================== retention
  describe("expire_report_exports and confirm_export_deleted (7-day retention)", () => {
    it("expires due files, fails old queued jobs, never touches running jobs; idempotent", async () => {
      await settle();
      await replica(() =>
        q(
          "UPDATE report_exports SET status = 'expired', file_deleted_at = COALESCE(file_deleted_at, now()) WHERE status IN ('ready', 'expired')",
        ),
      );
      const fresh = await ready("coord");
      const due = await ready("coord2");
      await shift(
        due.id,
        "completed_at = completed_at - interval '7 days 1 minute', expires_at = expires_at - interval '7 days 1 minute', started_at = started_at - interval '8 days'",
      );
      const oldQueued = await queued("admin");
      await shift(oldQueued, "created_at = now() - interval '25 hours'");
      const longRunning = await queued("owner");
      await claim(longRunning);
      await shift(
        longRunning,
        "created_at = now() - interval '23 hours', claimed_at = now() - interval '5 minutes'",
      );

      const first = await worker("SELECT * FROM app.expire_report_exports(100)");
      expect(first.map((r) => [r.export_id, r.storage_key])).toEqual([[due.id, due.key]]);
      expect(await row(due.id)).toMatchObject({ status: "expired", file_deleted_at: null });
      expect(await row(fresh.id)).toMatchObject({ status: "ready" });
      expect(await row(oldQueued)).toMatchObject({ status: "failed", failure_code: "stale" });
      expect(await row(longRunning)).toMatchObject({ status: "running" });
      const expired = (await audits(due.id)).filter((a) => a.action === "report.export_expired");
      expect(expired).toEqual([
        {
          action: "report.export_expired",
          actor_user_id: null,
          organization_id: A.id,
          details: {},
        },
      ]);

      // Again (e.g. storage deletion failed): the same file is offered again, no new events.
      const second = await worker("SELECT * FROM app.expire_report_exports(100)");
      expect(second.map((r) => r.export_id)).toEqual([due.id]);
      expect(
        (await audits(due.id)).filter((a) => a.action === "report.export_expired"),
      ).toHaveLength(1);

      // Confirm the deletion: recorded once; a wrong key or a second call changes nothing.
      expect(
        (
          await worker("SELECT app.confirm_export_deleted($1, $2) AS ok", [
            due.id,
            `${A.id}/${randomUUID()}`,
          ])
        )[0].ok,
      ).toBe(false);
      expect(
        (await worker("SELECT app.confirm_export_deleted($1, $2) AS ok", [due.id, due.key]))[0].ok,
      ).toBe(true);
      expect(
        (await worker("SELECT app.confirm_export_deleted($1, $2) AS ok", [due.id, due.key]))[0].ok,
      ).toBe(false);
      expect(
        (await worker("SELECT app.confirm_export_deleted($1, $2) AS ok", [fresh.id, fresh.key]))[0]
          .ok,
      ).toBe(false);
      expect(await worker("SELECT * FROM app.expire_report_exports(100)")).toEqual([]);
      // History stays: the row and its events remain; downloads are refused.
      const kept = await row(due.id);
      expect(kept).toMatchObject({ status: "expired", row_count: 10 });
      expect(kept.file_deleted_at).not.toBeNull();
      expect((await audits(due.id)).map((a) => a.action)).toContain("report.export_deleted");
      const [d] = await as("coord2", "SELECT * FROM app.authorize_export_download($1, $2)", [
        A.id,
        due.id,
      ]);
      expect(d).toMatchObject({ outcome: "denied", reason: "expired", storage_key: null });
      await expectError(worker("SELECT * FROM app.expire_report_exports(0)"), "22023");
      await settle();
    });
  });

  // ================================================================== audit privacy
  it("no audit event of any export contains a storage key, filter text or a message", async () => {
    const { rows } = await q(
      `SELECT a.action, a.details::text AS details, r.storage_key
         FROM audit_events a JOIN report_exports r ON r.id::text = a.target_id
        WHERE a.target_type = 'report_export' AND r.organization_id = ANY($1)`,
      [[A.id, B.id]],
    );
    expect(rows.length).toBeGreaterThan(50);
    const keys = rows.map((r) => r.storage_key).filter(Boolean) as string[];
    for (const r of rows) {
      for (const key of keys) expect(r.details).not.toContain(key.split("/")[1]);
      expect(r.details).not.toMatch(/Zed|Secretname|drop table|postgres|Error/);
      expect(r.action).toMatch(
        /^report\.export_(requested|started|completed|failed|downloaded|download_denied|download_link_issued|download_rate_limited|download_storage_unavailable|expired|deleted)$/,
      );
    }
  });
});
