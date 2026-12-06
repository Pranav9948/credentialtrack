import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_DB, acquireExpiryJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 11.8: certificate expiry tracking (drizzle/0032_certificate_expiry.sql,
 * src/server/training/certificate-expiry.ts and the scheduled job src/lambda/certificate-expiry.ts).
 *
 * The DATABASE clock is the only clock. Certificates are prepared by the test administrator
 * relative to the database's now() (triggers disabled for the fixture rows only - issuance is
 * covered by Stage 11.6). Exact boundaries are checked inside ONE transaction, where now() is
 * fixed, so nothing depends on timing or sleeps. The job runs against the real test database
 * through its real pg store and handler.
 */
describe.skipIf(!hasTestDatabase)("certificate expiry tracking (real database)", () => {
  let expiry: typeof import("@/server/training/certificate-expiry");
  let cert: typeof import("@/server/training/certificates");
  let job: typeof import("@/lambda/certificate-expiry");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
    program: string;
    cohort: string;
  }
  const mkOrg = (x: string): Org => ({
    id: randomUUID(),
    slug: `t118-${run}-${x}`,
    program: randomUUID(),
    cohort: randomUUID(),
  });
  const A = mkOrg("a");
  const B = mkOrg("b");
  const listsOrg = mkOrg("lists");
  const people: Record<string, { id: string; org: Org; role: Role }> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);

  const actor = (who: string) => ({
    user: { id: people[who].id },
    org: { id: people[who].org.id },
    role: people[who].role,
  });

  async function addPerson(who: string, role: Role, org: Org, name = `T118 ${who}`) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t118-${run}-${who}`,
      `t118-${run}-${who}@example.com`,
      name,
    ]);
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(
      "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '3 years')",
      [org.id, id, role],
    );
    await q("COMMIT");
    people[who] = { id, org, role };
  }

  let n = 0;
  /**
   * A certificate for a new learner. `expires`: SQL interval from now() (e.g. '20 days',
   * '-3 days') or null (never expires). Issued 2 years ago (so even expired ones are consistent).
   */
  async function certificate(
    org: Org,
    expires: string | null,
    opts: { revoked?: boolean; db?: pg.Client } = {},
  ) {
    const db = opts.db ?? admin;
    const who = `l${++n}`;
    const user = randomUUID();
    const enrollment = randomUUID();
    const id = randomUUID();
    const own = !opts.db;
    if (own) await db.query("BEGIN");
    try {
      await db.query("SET LOCAL session_replication_role = replica");
      await db.query("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        user,
        `t118-${run}-${who}`,
        `t118-${run}-${who}@example.com`,
        `T118 Learner ${n}`,
      ]);
      await db.query(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'learner', now() - interval '3 years')",
        [org.id, user],
      );
      await db.query(
        "INSERT INTO enrollments (id, organization_id, cohort_id, user_id, created_at) VALUES ($1,$2,$3,$4, now() - interval '3 years')",
        [enrollment, org.id, org.cohort, user],
      );
      await db.query(
        `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                 certificate_number, verification_code, title, issued_at,
                                 expires_at, status, requirements_snapshot, revoked_at,
                                 revocation_reason)
       VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
               'Certificate of Clinical Competence', now() - interval '2 years',
               CASE WHEN $6::text IS NULL THEN NULL ELSE now() + $6::interval END,
               $7::text::certificate_status, '{"version":1,"requirements":[]}'::jsonb,
               CASE WHEN $7::text = 'revoked' THEN now() END,
               CASE WHEN $7::text = 'revoked' THEN 'Test revocation' END)`,
        [id, org.id, enrollment, user, org.program, expires, opts.revoked ? "revoked" : "valid"],
      );
      if (own) await db.query("COMMIT");
    } catch (error) {
      if (own) await db.query("ROLLBACK");
      throw error;
    }
    people[who] = { id: user, org, role: "learner" };
    return { id, who, enrollment };
  }

  /** Moves a certificate's expiry (fixture only - real expiry dates never change). */
  async function setExpiry(id: string, expires: string) {
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q("UPDATE certificates SET expires_at = now() + $2::interval WHERE id = $1", [
      id,
      expires,
    ]);
    await q("COMMIT");
  }

  const flagsOf = (id: string) =>
    q(
      "SELECT f.flag::text AS flag, f.days_remaining FROM certificate_expiry_flags f WHERE f.certificate_id = $1 ORDER BY f.flag",
      [id],
    ).then((r) => r.rows);
  const expiryAuditOf = (id: string) =>
    q(
      `SELECT organization_id, actor_user_id, action, details FROM audit_events
        WHERE target_type = 'certificate' AND target_id = $1
          AND action IN ('certificate.expiring_soon', 'certificate.expired')
        ORDER BY created_at, action`,
      [id],
    ).then((r) => r.rows);

  /** One application-role transaction (rolled back). */
  async function asApp<T>(who: string | null, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (who) {
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [people[who].id, people[who].org.id],
        );
      }
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  const list = (who: string, filter: string, limit = 100, offset = 0, org = people[who].org.id) =>
    asApp(who, (db) =>
      db
        .query("SELECT * FROM app.certificate_expiry_list($1, $2, $3, $4)", [
          org,
          filter,
          limit,
          offset,
        ])
        .then((r) => r.rows),
    );
  const summary = (who: string, org = people[who].org.id) =>
    asApp(who, (db) =>
      db.query("SELECT * FROM app.certificate_expiry_summary($1)", [org]).then((r) => r.rows),
    );

  /** Captured job log lines. */
  function captureLog() {
    const lines: string[] = [];
    return { lines, log: job.jsonLogger((l) => lines.push(l)) };
  }
  /** Runs the job (real pg store) until nothing is left; returns the summary. */
  const runJob = (options: Parameters<typeof job.runExpiryFlagging>[2] = {}) =>
    job.runExpiryFlagging(job.createPgExpiryStore(appPool), captureLog().log, options);

  // The expiry job is global: never run it at the same time as another test file that does
  // (see acquireExpiryJobLock). Held for the whole file.
  let releaseExpiryJobLock: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    releaseExpiryJobLock = await acquireExpiryJobLock();
    process.env.DATABASE_URL = TEST_DB.app;
    expiry = await import("@/server/training/certificate-expiry");
    cert = await import("@/server/training/certificates");
    job = await import("@/lambda/certificate-expiry");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 4 });

    for (const org of [A, B]) {
      const owner = randomUUID();
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        owner,
        `t118-${run}-owner-${org.slug}`,
        `t118-${run}-owner-${org.slug}@example.com`,
        "T118 Owner",
      ]);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T118 ${org.slug}`, owner],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, owner],
      );
      people[org === A ? "owner" : "ownerB"] = { id: owner, org, role: "owner" };
      await q(
        `INSERT INTO programs (id, organization_id, name, status, certificate_title, certificate_validity_months)
         VALUES ($1,$2,'Program ${org.slug}','active','Certificate of Clinical Competence',12)`,
        [org.program, org.id],
      );
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'K', current_date - 1000, current_date + 30, 'active')`,
        [org.cohort, org.id, org.program],
      );
    }
    await addPerson("admin", "admin", A);
    await addPerson("coord", "coordinator", A);
    await addPerson("assessor", "assessor", A);
    await addPerson("learner", "learner", A);
    // Process everything already in the test database first, so counts below are ours.
    await runJob();
  }, 120_000); // may wait for the other expiry-job test file (acquireExpiryJobLock)

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, listsOrg.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t118-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
    await releaseExpiryJobLock?.();
  });

  // ---------------------------------------------------------------- structure and security
  describe("functions, privileges and row-level security", () => {
    it("trusted functions: helper-role owner, SECURITY DEFINER, fixed search_path, no PUBLIC EXECUTE", async () => {
      const { rows } = await q(
        `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
                p.proacl::text AS acl,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app'
            AND p.proname IN ('certificate_days_remaining', 'certificate_expiry_window',
                              'certificate_expiry_summary', 'certificate_expiry_list',
                              'flag_certificate_expiry')
          ORDER BY p.proname`,
      );
      expect(rows.map((r) => r.proname)).toEqual([
        "certificate_days_remaining",
        "certificate_expiry_list",
        "certificate_expiry_summary",
        "certificate_expiry_window",
        "flag_certificate_expiry",
      ]);
      for (const r of rows) {
        expect(r, r.proname).toMatchObject({
          owner: "credentialtrack_rls",
          prosecdef: true,
          proconfig: ["search_path=pg_catalog"],
          app: true,
        });
        expect(r.acl, r.proname).not.toMatch(/(^|[{,])=X/);
      }
    });

    it("certificate_expiry_flags: forced RLS, no app-role privilege, helper role insert-only", async () => {
      const { rows } = await q(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
          WHERE oid = 'public.certificate_expiry_flags'::regclass`,
      );
      expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const p = await q(
        `SELECT r, p, has_table_privilege(r, 'public.certificate_expiry_flags', p) AS has
           FROM unnest(ARRAY['credentialtrack_app', 'credentialtrack_rls']) r,
                unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`,
      );
      const has = Object.fromEntries(p.rows.map((x) => [`${x.r}:${x.p}`, x.has]));
      for (const priv of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        expect(has[`credentialtrack_app:${priv}`], priv).toBe(false);
      }
      expect([has["credentialtrack_rls:SELECT"], has["credentialtrack_rls:INSERT"]]).toEqual([
        true,
        true,
      ]);
      expect([has["credentialtrack_rls:UPDATE"], has["credentialtrack_rls:DELETE"]]).toEqual([
        false,
        false,
      ]);
      await expect(
        asApp("owner", (db) => db.query("SELECT * FROM certificate_expiry_flags")),
      ).rejects.toMatchObject({ code: "42501" });
    });

    it("flags must match their days and belong to the certificate's organization", async () => {
      const c = await certificate(A, "20 days");
      const insert = (org: string, flag: string, days: number) =>
        q(
          `INSERT INTO certificate_expiry_flags (certificate_id, organization_id, flag, expires_at, days_remaining)
           VALUES ($1,$2,$3, now(), $4)`,
          [c.id, org, flag, days],
        );
      await expect(insert(B.id, "expiring_30", 20)).rejects.toMatchObject({ code: "23503" });
      for (const [flag, days] of [
        ["expiring_30", 31],
        ["expiring_30", 0],
        ["expiring_60", 30],
        ["expiring_90", 91],
        ["expired", 1],
      ] as const) {
        await expect(insert(A.id, flag, days), `${flag} ${days}`).rejects.toMatchObject({
          constraint: "certificate_expiry_flags_days",
        });
      }
    });
  });

  // ---------------------------------------------------------------- the calculation
  describe("expiry calculation (database clock, exact boundaries)", () => {
    /** Evaluates expressions in ONE admin transaction (now() fixed). */
    async function atFixedNow(timeZone = "UTC") {
      await q("BEGIN");
      await q(`SET LOCAL TimeZone = '${timeZone}'`);
      const { rows } = await q(
        `SELECT x.label, app.certificate_expiry_window('valid', now() + x.d) AS w,
                app.certificate_days_remaining(now() + x.d) AS days,
                app.certificate_state('valid', now() + x.d) AS state
           FROM (VALUES ('-1 day', interval '-1 day'), ('-1 second', interval '-1 second'),
                        ('0', interval '0'), ('+1 second', interval '1 second'),
                        ('+1 day', interval '24 hours'), ('+30d', interval '720 hours'),
                        ('+30d+1s', interval '720 hours 1 second'),
                        ('+60d', interval '1440 hours'), ('+60d+1s', interval '1440 hours 1 second'),
                        ('+90d', interval '2160 hours'), ('+90d+1s', interval '2160 hours 1 second'),
                        ('+400d', interval '9600 hours')) AS x(label, d)`,
      );
      await q("ROLLBACK");
      return Object.fromEntries(rows.map((r) => [r.label, [r.state, r.w, r.days]]));
    }

    it("boundaries: expired AT the expiry instant; windows 30/60/90 inclusive; days rounded up", async () => {
      expect(await atFixedNow()).toEqual({
        "-1 day": ["expired", null, -1],
        "-1 second": ["expired", null, 0],
        "0": ["expired", null, 0],
        "+1 second": ["valid", 30, 1],
        "+1 day": ["valid", 30, 1],
        "+30d": ["valid", 30, 30],
        "+30d+1s": ["valid", 60, 31],
        "+60d": ["valid", 60, 60],
        "+60d+1s": ["valid", 90, 61],
        "+90d": ["valid", 90, 90],
        "+90d+1s": ["valid", null, 91],
        "+400d": ["valid", null, 400],
      });
    });

    it("the same in every time zone, including across daylight-saving changes", async () => {
      const utc = await atFixedNow("UTC");
      for (const tz of ["America/New_York", "Pacific/Auckland", "Asia/Kolkata", "Europe/London"]) {
        expect(await atFixedNow(tz), tz).toEqual(utc);
      }
    });

    it("no expiry never expires; revoked is never valid or expiring", async () => {
      const { rows } = await q(
        `SELECT app.certificate_expiry_window('valid', NULL) AS w1,
                app.certificate_days_remaining(NULL) AS d1,
                app.certificate_state('valid', NULL) AS s1,
                app.certificate_expiry_window('revoked', now() + interval '10 days') AS w2,
                app.certificate_state('revoked', now() + interval '10 days') AS s2,
                app.certificate_state('revoked', now() - interval '10 days') AS s3,
                app.certificate_expiry_window(NULL, now() + interval '10 days') AS w3`,
      );
      expect(rows[0]).toEqual({
        w1: null,
        d1: null,
        s1: "valid",
        w2: null,
        s2: "revoked",
        s3: "revoked",
        w3: null,
      });
    });

    it("learner and staff certificate views carry the window and the days remaining", async () => {
      const c = await certificate(A, "20 days");
      const [view] = await cert.listEnrollmentCertificates(actor("coord"), c.enrollment);
      expect(view).toMatchObject({ state: "valid", expiryWindow: 30, daysRemaining: 20 });
      const [mine] = await cert.listMyCertificates(actor(c.who), c.enrollment);
      expect(mine).toMatchObject({ state: "valid", expiryWindow: 30, daysRemaining: 20 });
      const x = await certificate(A, "-5 days");
      const [expired] = await cert.listEnrollmentCertificates(actor("coord"), x.enrollment);
      expect(expired).toMatchObject({ state: "expired", expiryWindow: null, daysRemaining: -5 });
      const r = await certificate(A, "20 days", { revoked: true });
      const [revoked] = await cert.listEnrollmentCertificates(actor("coord"), r.enrollment);
      expect(revoked).toMatchObject({ state: "revoked", expiryWindow: null });
      const f = await certificate(A, null);
      const [forever] = await cert.listEnrollmentCertificates(actor("coord"), f.enrollment);
      expect(forever).toMatchObject({ state: "valid", expiryWindow: null, daysRemaining: null });
    });
  });

  // ---------------------------------------------------------------- staff lists
  describe("staff lists (app.certificate_expiry_summary / _list)", () => {
    const L = listsOrg;
    const ids: Record<string, string> = {};
    beforeAll(async () => {
      const owner = randomUUID();
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        owner,
        `t118-${run}-lists-owner`,
        `t118-${run}-lists-owner@example.com`,
        "T118 Lists Owner",
      ]);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T118 Lists',$3)",
        [L.id, L.slug, owner],
      );
      await q(
        `INSERT INTO programs (id, organization_id, name, status, certificate_title, certificate_validity_months)
         VALUES ($1,$2,'Lists program','active','Certificate of Clinical Competence',12)`,
        [L.program, L.id],
      );
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'K', current_date - 1000, current_date + 30, 'active')`,
        [L.cohort, L.id, L.program],
      );
      await addPerson("listOwner", "owner", L);
      await addPerson("listCoord", "coordinator", L);
      await addPerson("listAssessor", "assessor", L);
      await addPerson("listLearner", "learner", L);
      for (const [key, expires, revoked] of [
        ["d5", "5 days", false],
        ["d25", "25 days", false],
        ["d45", "45 days", false],
        ["d80", "80 days", false],
        ["d200", "200 days", false],
        ["x3", "-3 days", false],
        ["x40", "-40 days", false],
        ["never", null, false],
        ["rev", "10 days", true],
        ["revExpired", "-10 days", true],
      ] as const) {
        ids[key] = (await certificate(L, expires, { revoked })).id;
      }
    });
    const idsOf = (rows: { certificate_id: string }[]) =>
      rows.map((r) => Object.entries(ids).find(([, v]) => v === r.certificate_id)?.[0]);

    it("summary counts (within_N cumulative; revoked and no-expiry separate)", async () => {
      expect(await summary("listCoord")).toEqual([
        {
          active: 6, // d5 d25 d45 d80 d200 never
          no_expiry: 1,
          within_30: 2,
          within_60: 3,
          within_90: 4,
          expired: 2,
          revoked: 2,
        },
      ]);
    });

    it("filters: within 30/60/90 soonest first, expired newest first, revoked, no expiry", async () => {
      expect(idsOf(await list("listCoord", "expiring_30"))).toEqual(["d5", "d25"]);
      expect(idsOf(await list("listCoord", "expiring_60"))).toEqual(["d5", "d25", "d45"]);
      expect(idsOf(await list("listCoord", "expiring_90"))).toEqual(["d5", "d25", "d45", "d80"]);
      expect(idsOf(await list("listCoord", "expired"))).toEqual(["x3", "x40"]);
      expect(idsOf(await list("listCoord", "revoked")).sort()).toEqual(["rev", "revExpired"]);
      expect(idsOf(await list("listCoord", "no_expiry"))).toEqual(["never"]);
    });

    it("rows: one window per certificate, days remaining, holder and program - never the code", async () => {
      const rows = await list("listOwner", "expiring_90");
      expect(rows.map((r) => [r.state, r.expiry_window, r.days_remaining])).toEqual([
        ["valid", 30, 5],
        ["valid", 30, 25],
        ["valid", 60, 45],
        ["valid", 90, 80],
      ]);
      expect(rows[0]).toMatchObject({
        program_name: "Lists program",
        certificate_title: "Certificate of Clinical Competence",
        total_count: 4,
      });
      expect(rows[0].holder_name).toMatch(/^T118 Learner/);
      expect(Object.keys(rows[0])).not.toContain("verification_code");
      const codes = (
        await q("SELECT verification_code FROM certificates WHERE organization_id = $1", [L.id])
      ).rows.map((r) => r.verification_code);
      const text = JSON.stringify(await list("listOwner", "revoked"));
      for (const code of codes) expect(text).not.toContain(code);
      expect(text).not.toContain("Test revocation");
      const [revoked] = await list("listOwner", "revoked");
      expect(revoked).toMatchObject({ state: "revoked", expiry_window: null });
    });

    it("database pagination: limit/offset with the total", async () => {
      const page1 = await list("listCoord", "expiring_90", 3, 0);
      const page2 = await list("listCoord", "expiring_90", 3, 3);
      expect(idsOf(page1)).toEqual(["d5", "d25", "d45"]);
      expect(idsOf(page2)).toEqual(["d80"]);
      expect([page1[0].total_count, page2[0].total_count]).toEqual([4, 4]);
      expect(await list("listCoord", "expiring_90", 3, 30)).toEqual([]);
    });

    it("permissions: owner/admin/coordinator only; assessors and learners are refused", async () => {
      await addPerson("listAdmin", "admin", L);
      for (const who of ["listOwner", "listAdmin", "listCoord"]) {
        expect((await list(who, "expired")).length, who).toBe(2);
      }
      for (const who of ["listAssessor", "listLearner"]) {
        await expect(list(who, "expired"), who).rejects.toMatchObject({ code: "42501" });
        await expect(summary(who), who).rejects.toMatchObject({ code: "42501" });
      }
    });

    it("tenant isolation: another organization's staff see nothing; no session sees nothing", async () => {
      // Organization A's owner naming L: the session organization differs -> nothing.
      expect(await list("owner", "expired", 100, 0, L.id)).toEqual([]);
      expect(await summary("owner", L.id)).toEqual([]);
      // Organization A's own lists never contain L's certificates.
      const mine = await list("owner", "expiring_90");
      expect(mine.some((r) => Object.values(ids).includes(r.certificate_id))).toBe(false);
      expect(
        await asApp(null, (db) =>
          db
            .query("SELECT * FROM app.certificate_expiry_list($1,'expired',10,0)", [L.id])
            .then((r) => r.rows),
        ),
      ).toEqual([]);
    });

    it("refuses unknown filters and invalid pages", async () => {
      await expect(list("listCoord", "everything")).rejects.toMatchObject({ code: "22023" });
      await expect(list("listCoord", "expired", 0)).rejects.toMatchObject({ code: "22023" });
      await expect(list("listCoord", "expired", 101)).rejects.toMatchObject({ code: "22023" });
      await expect(list("listCoord", "expired", 10, -1)).rejects.toMatchObject({
        code: "22023",
      });
    });

    it("the service returns the summary and one page from the same snapshot; assessors get 403", async () => {
      const page = await expiry.getCertificateExpiryPage(actor("listCoord"), {
        filter: "expiring_60",
        page: 1,
      });
      expect(page.summary).toEqual({
        active: 6,
        noExpiry: 1,
        within30: 2,
        within60: 3,
        within90: 4,
        expired: 2,
        revoked: 2,
      });
      expect(page.items.map((i) => [i.expiryWindow, i.daysRemaining])).toEqual([
        [30, 5],
        [30, 25],
        [60, 45],
      ]);
      expect(page).toMatchObject({ total: 3, hasNext: false, pageSize: 25 });
      await expect(
        expiry.getCertificateExpiryPage(actor("listAssessor"), { filter: "expired", page: 1 }),
      ).rejects.toMatchObject({ name: "ForbiddenError" });
      const beyond = await expiry.getCertificateExpiryPage(actor("listCoord"), {
        filter: "expired",
        page: 9,
      });
      expect(beyond).toMatchObject({ items: [], total: 0, hasNext: false });
    });
  });

  // ---------------------------------------------------------------- flagging and the job
  describe("expiry flagging and the scheduled job", () => {
    // Process everything pending from earlier groups. The job is GLOBAL (every organization) and
    // other test files may create or flag certificates at the same moment when files run in
    // parallel, so exact checks are made on this file's own certificates and organizations; the
    // job's run totals are only checked as "at least" (exact counting: tests/lambda, fake store).
    const orgExpiryCounts = async (orgId: string) =>
      (
        await q(
          `SELECT (SELECT count(*)::int FROM certificate_expiry_flags WHERE organization_id = $1) AS flags,
                  (SELECT count(*)::int FROM audit_events WHERE organization_id = $1
                      AND action IN ('certificate.expiring_soon','certificate.expired')) AS audits`,
          [orgId],
        )
      ).rows[0] as { flags: number; audits: number };

    beforeEach(async () => {
      await runJob();
    });

    it("flags the CURRENT threshold once; revoked and no-expiry never; audit once, no actor, no code", async () => {
      const c90 = await certificate(B, "80 days");
      const c60 = await certificate(B, "50 days");
      const c30 = await certificate(B, "20 days");
      const cx = await certificate(B, "-2 days");
      const far = await certificate(B, "200 days");
      const never = await certificate(B, null);
      const rev = await certificate(B, "20 days", { revoked: true });
      const revX = await certificate(B, "-2 days", { revoked: true });

      const first = await runJob();
      expect(first).toMatchObject({ status: "complete", stoppedBecause: "done" });
      // At least our 4 (another file's certificates may be flagged in the same run).
      expect(first.totals.flagged).toBeGreaterThanOrEqual(4);
      expect(await flagsOf(c90.id)).toEqual([{ flag: "expiring_90", days_remaining: 80 }]);
      expect(await flagsOf(c60.id)).toEqual([{ flag: "expiring_60", days_remaining: 50 }]);
      expect(await flagsOf(c30.id)).toEqual([{ flag: "expiring_30", days_remaining: 20 }]);
      expect(await flagsOf(cx.id)).toEqual([{ flag: "expired", days_remaining: -2 }]);
      for (const c of [far, never, rev, revX]) expect(await flagsOf(c.id)).toEqual([]);

      const audit = await expiryAuditOf(c30.id);
      expect(audit).toEqual([
        {
          organization_id: B.id,
          actor_user_id: null,
          action: "certificate.expiring_soon",
          details: expect.objectContaining({
            certificateId: c30.id,
            flag: "expiring_30",
            daysRemaining: 20,
          }),
        },
      ]);
      expect((await expiryAuditOf(cx.id)).map((a) => a.action)).toEqual(["certificate.expired"]);
      const code = (await q("SELECT verification_code FROM certificates WHERE id = $1", [c30.id]))
        .rows[0].verification_code;
      expect(JSON.stringify(audit)).not.toContain(code);

      // Repeated invocations: nothing new in this organization, no duplicate flags or audit events.
      const settled = await orgExpiryCounts(B.id);
      for (let i = 0; i < 3; i++) {
        expect((await runJob()).status).toBe("complete");
        expect(await orgExpiryCounts(B.id)).toEqual(settled);
      }
      expect(await flagsOf(c30.id)).toHaveLength(1);
      expect(await expiryAuditOf(c30.id)).toHaveLength(1);
    });

    it("progression: 90 -> (skips 60) -> 30 -> expired, each once; a revoked certificate stops", async () => {
      const c = await certificate(A, "85 days");
      await runJob();
      expect((await flagsOf(c.id)).map((f) => f.flag)).toEqual(["expiring_90"]);
      await setExpiry(c.id, "10 days");
      await runJob();
      expect((await flagsOf(c.id)).map((f) => f.flag)).toEqual(["expiring_90", "expiring_30"]);
      await setExpiry(c.id, "-1 day");
      await runJob();
      expect((await flagsOf(c.id)).map((f) => f.flag)).toEqual([
        "expiring_90",
        "expiring_30",
        "expired",
      ]);
      expect((await expiryAuditOf(c.id)).map((a) => a.action)).toEqual([
        "certificate.expiring_soon",
        "certificate.expiring_soon",
        "certificate.expired",
      ]);
      // Revoked after an early flag: never flagged again; the flag stays as history.
      const r = await certificate(A, "70 days");
      await runJob();
      await q(
        "UPDATE certificates SET status = 'revoked', revocation_reason = 'Test revocation' WHERE id = $1",
        [r.id],
      );
      await setExpiry(r.id, "-1 day");
      await runJob();
      expect((await flagsOf(r.id)).map((f) => f.flag)).toEqual(["expiring_90"]);
    });

    it("a late first look flags only the narrowest threshold (no 90/60 for an expired certificate)", async () => {
      const c = await certificate(A, "-100 days");
      await runJob();
      expect(await flagsOf(c.id)).toEqual([{ flag: "expired", days_remaining: -100 }]);
    });

    it("exact flag boundaries at a fixed database time", async () => {
      // One admin transaction: the fixture and the flagging see the same now().
      await q("BEGIN");
      try {
        const at30 = await certificate(A, "720 hours", { db: admin });
        const after30 = await certificate(A, "720 hours 1 second", { db: admin });
        const at90 = await certificate(A, "2160 hours", { db: admin });
        const after90 = await certificate(A, "2160 hours 1 second", { db: admin });
        const atNow = await certificate(A, "0 seconds", { db: admin });
        await q("SET LOCAL session_replication_role = origin");
        await q("SELECT * FROM app.flag_certificate_expiry(1000)");
        const flags = await q(
          "SELECT certificate_id, flag::text, days_remaining FROM certificate_expiry_flags WHERE certificate_id = ANY($1)",
          [[at30.id, after30.id, at90.id, after90.id, atNow.id]],
        );
        const by = Object.fromEntries(
          flags.rows.map((f) => [f.certificate_id, [f.flag, f.days_remaining]]),
        );
        expect(by[at30.id]).toEqual(["expiring_30", 30]);
        expect(by[after30.id]).toEqual(["expiring_60", 31]);
        expect(by[at90.id]).toEqual(["expiring_90", 90]);
        expect(by[after90.id]).toBeUndefined();
        expect(by[atNow.id]).toEqual(["expired", 0]);
      } finally {
        await q("ROLLBACK");
      }
    });

    it("multiple organizations: each flag and audit event stays in its certificate's organization", async () => {
      const a = await certificate(A, "15 days");
      const b = await certificate(B, "15 days");
      await runJob();
      expect((await expiryAuditOf(a.id))[0].organization_id).toBe(A.id);
      expect((await expiryAuditOf(b.id))[0].organization_id).toBe(B.id);
      const flagOrgs = await q(
        "SELECT certificate_id, organization_id FROM certificate_expiry_flags WHERE certificate_id = ANY($1)",
        [[a.id, b.id]],
      );
      expect(
        Object.fromEntries(flagOrgs.rows.map((r) => [r.certificate_id, r.organization_id])),
      ).toEqual({
        [a.id]: A.id,
        [b.id]: B.id,
      });
    });

    it("large sets: batches until done; a batch limit stops early and the next run finishes", async () => {
      const big = mkOrg("big");
      const owner = randomUUID();
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        owner,
        `t118-${run}-big-owner`,
        `t118-${run}-big-owner@example.com`,
        "T118 Big",
      ]);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T118 Big',$3)",
        [big.id, big.slug, owner],
      );
      await q(
        `INSERT INTO programs (id, organization_id, name, status, certificate_title, certificate_validity_months)
         VALUES ($1,$2,'Big','active','Certificate of Clinical Competence',12)`,
        [big.program, big.id],
      );
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'K', current_date - 1000, current_date + 30, 'active')`,
        [big.cohort, big.id, big.program],
      );
      // 230 certificates in one statement set (replica mode for the fixture rows only).
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q(
        `WITH u AS (
           INSERT INTO users (id, cognito_sub, email, name)
           SELECT gen_random_uuid(), 't118-${run}-big-' || i, 't118-${run}-big-' || i || '@example.com', 'Big ' || i
             FROM generate_series(1, 230) i RETURNING id, name),
         m AS (INSERT INTO memberships (organization_id, user_id, role, created_at)
               SELECT $1, id, 'learner', now() - interval '3 years' FROM u RETURNING user_id),
         e AS (INSERT INTO enrollments (organization_id, cohort_id, user_id, created_at)
               SELECT $1, $2, user_id, now() - interval '3 years' FROM m RETURNING id, user_id)
         INSERT INTO certificates (organization_id, enrollment_id, learner_user_id, program_id,
                                   certificate_number, verification_code, title, issued_at,
                                   expires_at, requirements_snapshot)
         SELECT $1, e.id, e.user_id, $3, app.new_certificate_number(now()),
                app.new_certificate_code(), 'Big certificate', now() - interval '2 years',
                now() + make_interval(days => (row_number() OVER ())::int % 120 - 20),
                '{}'::jsonb
           FROM e`,
        [big.id, big.cohort, big.program],
      );
      await q("COMMIT");
      const expected = (
        await q(
          `SELECT count(*)::int AS n FROM certificates
            WHERE organization_id = $1 AND expires_at <= now() + interval '2160 hours'`,
          [big.id],
        )
      ).rows[0].n;
      expect(expected).toBeGreaterThan(150);

      const partial = await runJob({ batchSize: 50, maxBatches: 2 });
      expect(partial).toMatchObject({
        status: "incomplete",
        stoppedBecause: "max-batches",
        batches: 2,
      });
      // Two full batches of 50: more than 150 are pending, so both batches are full.
      expect(partial.totals.flagged).toBe(100);
      const rest = await runJob({ batchSize: 50 });
      expect(rest.status).toBe("complete");
      // The run total may include other files' certificates, or miss some of ours that another
      // file's run flagged first; the exact checks are the per-organization counts below.
      expect(rest.totals.flagged).toBeGreaterThan(0);
      const flagged = (
        await q(
          "SELECT count(*)::int AS n FROM certificate_expiry_flags WHERE organization_id = $1",
          [big.id],
        )
      ).rows[0].n;
      expect(flagged).toBe(expected);
      const audits = (
        await q(
          `SELECT count(*)::int AS n FROM audit_events WHERE organization_id = $1
              AND action IN ('certificate.expiring_soon','certificate.expired')`,
          [big.id],
        )
      ).rows[0].n;
      expect(audits).toBe(expected);
      await q("DELETE FROM organizations WHERE id = $1", [big.id]);
    });

    it("overlapping runs never duplicate flags or audit events", async () => {
      const made = [];
      for (let i = 0; i < 30; i++) made.push(await certificate(B, `${10 + i} days`));
      const results = await Promise.all([
        runJob({ batchSize: 7 }),
        runJob({ batchSize: 7 }),
        runJob({ batchSize: 7 }),
      ]);
      for (const r of results) expect(r.status).toBe("complete");
      // Another run picks up anything skipped while locked.
      expect((await runJob()).status).toBe("complete");
      // Exactly one flag and one audit event per certificate, whichever run flagged it. (The
      // runs' totals are not compared with 30: the job is global, and other test files running
      // in parallel can add certificates to - or flag ours in - the same window.)
      for (const c of made) {
        expect(await flagsOf(c.id)).toHaveLength(1);
        expect(await expiryAuditOf(c.id)).toHaveLength(1);
      }
    });

    it("partial failure: committed batches stay, the failed one leaves nothing, the retry completes", async () => {
      // Expired about 1.9 years ago (still after the helper's issue date, 2 years ago): the job
      // takes the soonest expiry first across ALL organizations, so these 12 are always the first
      // in line - other test files running in parallel only create certificates expired days ago.
      const made = [];
      for (let i = 0; i < 12; i++) made.push(await certificate(A, `${-700 + i} days`));
      const real = job.createPgExpiryStore(appPool);
      let calls = 0;
      const flaky = {
        flagBatch: async (size: number) => {
          if (++calls === 2)
            throw Object.assign(new Error("connection reset by peer"), { code: "ECONNRESET" });
          return real.flagBatch(size);
        },
      };
      const { lines, log } = captureLog();
      const error = await job
        .runExpiryFlagging(flaky, log, { batchSize: 5 })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(job.ExpiryRunError);
      expect((error as InstanceType<typeof job.ExpiryRunError>).summary).toMatchObject({
        status: "incomplete",
        stoppedBecause: "error",
        batches: 1,
        totals: { flagged: 5 },
      });
      const flaggedNow = (
        await q(
          "SELECT count(*)::int AS n FROM certificate_expiry_flags WHERE certificate_id = ANY($1)",
          [made.map((m) => m.id)],
        )
      ).rows[0].n;
      expect(flaggedNow).toBe(5);
      expect(lines.join("\n")).not.toContain("connection reset by peer");
      expect(lines.at(-1)).toContain('"code":"ECONNRESET"');
      const retry = await runJob({ batchSize: 5 });
      expect(retry.status).toBe("complete");
      for (const c of made) expect(await flagsOf(c.id)).toHaveLength(1);
    });

    it("a failing statement rolls back its whole batch (no flag without its audit event)", async () => {
      const c = await certificate(A, "12 days");
      // Make the audit insert fail for this run only (inside one admin transaction).
      await q("BEGIN");
      await q(
        `CREATE FUNCTION pg_temp.fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'audit unavailable'; END $$`,
      );
      await q(
        "CREATE TRIGGER t118_fail BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION pg_temp.fail_audit()",
      );
      await expect(q("SELECT * FROM app.flag_certificate_expiry(1000)")).rejects.toThrow(
        "audit unavailable",
      );
      await q("ROLLBACK");
      expect(await flagsOf(c.id)).toEqual([]);
      await runJob();
      expect(await flagsOf(c.id)).toHaveLength(1);
      expect(await expiryAuditOf(c.id)).toHaveLength(1);
    });

    it("empty run: nothing to flag -> complete, zero counts, one batch", async () => {
      await runJob();
      // Another test file may create a certificate between two runs (parallel files share the
      // database); retry a few times until a run finds nothing, then check its exact shape.
      let s = await runJob();
      for (let i = 0; i < 5 && s.totals.flagged > 0; i++) s = await runJob();
      expect(s).toEqual({
        status: "complete",
        stoppedBecause: "done",
        batches: 1,
        totals: { flagged: 0, expiring90: 0, expiring60: 0, expiring30: 0, expired: 0 },
      });
    });

    it("database connection failure: a clear error, no URL or password in the logs", async () => {
      const bad = new pg.Pool({
        connectionString: "postgres://nobody:SECRET-PASSWORD@127.0.0.1:1/none",
        connectionTimeoutMillis: 2000,
      });
      const { lines, log } = captureLog();
      const handler = job.createHandler({ getPool: () => bad, log });
      const error = await handler({}).catch((e: unknown) => e);
      await bad.end();
      expect(error).toBeInstanceOf(job.ExpiryRunError);
      const text = lines.join("\n");
      expect(text).toContain('"level":"error"');
      expect(text).not.toContain("SECRET-PASSWORD");
      expect(text).not.toContain("127.0.0.1");
      expect(text).not.toContain("postgres://");
    });

    it("the handler: real pool, structured logs with counts only, no personal data", async () => {
      const c = await certificate(B, "33 days");
      const number = (
        await q("SELECT certificate_number, verification_code FROM certificates WHERE id = $1", [
          c.id,
        ])
      ).rows[0];
      const { lines, log } = captureLog();
      const handler = job.createHandler({
        getPool: () => appPool,
        log,
        options: { batchSize: 100 },
      });
      const result = await handler(
        { source: "aws.events" },
        { getRemainingTimeInMillis: () => 600_000 },
      );
      expect(result.status).toBe("complete");
      expect(result.totals.expiring60).toBeGreaterThanOrEqual(1);
      expect(await flagsOf(c.id)).toEqual([{ flag: "expiring_60", days_remaining: 33 }]);
      for (const line of lines) {
        const parsed = JSON.parse(line);
        expect(parsed).toMatchObject({ level: expect.any(String), msg: expect.any(String) });
      }
      const text = lines.join("\n");
      for (const secret of [
        number.certificate_number,
        number.verification_code,
        c.id,
        B.id,
        "T118",
        TEST_DB.app,
      ]) {
        expect(text).not.toContain(secret);
      }
    });
  });
});
