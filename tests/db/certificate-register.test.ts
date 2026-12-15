import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, acquireExpiryJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 11.10: the certificate register, a certificate's staff detail/history and a learner's
 * own certificates (drizzle/0034_certificate_register.sql, src/server/training/
 * certificate-register.ts) against the real database as the application role.
 *
 * Organization R holds a fixed set of ten certificates (issue dates fixed; expiry dates relative
 * to the database clock), so every filter has an exact expected result. Organization B is the
 * "other tenant". Certificates are prepared by the test administrator (issuance is covered by
 * Stage 11.6); the one revocation that produces history goes through app.revoke_certificate.
 */
describe.skipIf(!hasTestDatabase)("certificate register (real database)", () => {
  let reg: typeof import("@/server/training/certificate-register");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
    p1: string;
    p2: string;
    cohort: string;
  }
  const mkOrg = (x: string): Org => ({
    id: randomUUID(),
    slug: `t1110-${run}-${x}`,
    p1: randomUUID(),
    p2: randomUUID(),
    cohort: randomUUID(),
  });
  const R = mkOrg("r");
  const B = mkOrg("b");
  const people: Record<string, { id: string; org: Org; role: Role }> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const actor = (who: string) => ({
    user: { id: people[who].id },
    org: { id: people[who].org.id },
    role: people[who].role,
  });

  async function addPerson(who: string, role: Role, org: Org, name = `T1110 ${who}`) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t1110-${run}-${who}`,
      `t1110-${run}-${who}@example.com`,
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

  /** A learner of `org` (created once per key). */
  async function learner(org: Org, key: string, name: string) {
    if (!people[key]) await addPerson(key, "learner", org, name);
    return people[key].id;
  }

  /** One certificate (administrator fixture). */
  async function certificate(
    org: Org,
    o: {
      learner: string;
      program: string;
      issued: string;
      expires: string | null;
      revoked?: boolean;
    },
  ) {
    const id = randomUUID();
    const enrollment = randomUUID();
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      // Its own cohort of the certificate's program (one open enrollment per learner and cohort).
      const cohort = randomUUID();
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,$4, current_date - 1000, current_date + 30, 'active')`,
        [cohort, org.id, o.program, `K ${cohort.slice(0, 8)}`],
      );
      await q(
        "INSERT INTO enrollments (id, organization_id, cohort_id, user_id, created_at) VALUES ($1,$2,$3,$4, now() - interval '3 years')",
        [enrollment, org.id, cohort, people[o.learner].id],
      );
      await q(
        `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                   certificate_number, verification_code, title, issued_at,
                                   expires_at, status, requirements_snapshot, revoked_at,
                                   revocation_reason)
         VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
                 'Certificate of Clinical Competence', $6::timestamptz,
                 CASE WHEN $7::text IS NULL THEN NULL ELSE now() + $7::interval END,
                 $8::text::certificate_status, '{"version":1,"requirements":[{"kind":"course"}]}'::jsonb,
                 CASE WHEN $8::text = 'revoked' THEN now() END,
                 CASE WHEN $8::text = 'revoked' THEN 'Test revocation' END)`,
        [
          id,
          org.id,
          enrollment,
          people[o.learner].id,
          o.program,
          o.issued,
          o.expires,
          o.revoked ? "revoked" : "valid",
        ],
      );
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
    const number = (await q("SELECT certificate_number FROM certificates WHERE id = $1", [id]))
      .rows[0].certificate_number as string;
    return { id, enrollment, number };
  }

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

  interface Filters {
    status?: string;
    program?: string | null;
    learner?: string | null;
    number?: string | null;
    issuedFrom?: string | null;
    issuedTo?: string | null;
    expiresFrom?: string | null;
    expiresTo?: string | null;
    sort?: string;
    limit?: number;
    offset?: number;
    org?: string;
  }
  /** app.certificate_register as `who`: the rows. */
  const register = (who: string, f: Filters = {}) =>
    asApp(who, (db) =>
      db
        .query(
          `SELECT * FROM app.certificate_register($1, $2, $3, $4, $5, $6::date, $7::date, $8::date,
                                                  $9::date, $10, $11, $12)`,
          [
            f.org ?? people[who].org.id,
            f.status ?? "all",
            f.program ?? null,
            f.learner ?? null,
            f.number ?? null,
            f.issuedFrom ?? null,
            f.issuedTo ?? null,
            f.expiresFrom ?? null,
            f.expiresTo ?? null,
            f.sort ?? "issued_desc",
            f.limit ?? 100,
            f.offset ?? 0,
          ],
        )
        .then((r) => r.rows),
    );
  const ids = (rows: { certificate_id: string }[]) => rows.map((r) => r.certificate_id);
  const refusal = (who: string | null, f: Filters = {}) =>
    asApp(who, (db) =>
      db.query(
        `SELECT * FROM app.certificate_register($1, $2, $3, $4, $5, $6::date, $7::date, $8::date,
                                                $9::date, $10, $11, $12)`,
        [
          f.org ?? R.id,
          f.status ?? "all",
          f.program ?? null,
          f.learner ?? null,
          f.number ?? null,
          f.issuedFrom ?? null,
          f.issuedTo ?? null,
          f.expiresFrom ?? null,
          f.expiresTo ?? null,
          f.sort ?? "issued_desc",
          f.limit ?? 100,
          f.offset ?? 0,
        ],
      ),
    ).then(
      (r) => ({ rows: r.rows.length }),
      (e: { code?: string; message?: string }) => ({ code: e.code, message: e.message }),
    );

  // The fixed certificates of R (filled in beforeAll).
  const C: Record<string, { id: string; enrollment: string; number: string }> = {};
  const set = (...keys: string[]) => keys.map((k) => C[k].id).sort();
  const sorted = (rows: { certificate_id: string }[]) => ids(rows).sort();
  let today: string; // the database's current UTC date
  const plusDays = (n: number) => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };

  // This file commits certificates that the global expiry job (run by other test files) picks up.
  // Without this lock the job and the clean-up below can deadlock: see certificate-documents.test.ts.
  // Its own step: it only waits its turn. Held until the clean-up is done.
  let releaseExpiryJobLock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    releaseExpiryJobLock = await acquireExpiryJobLock();
  }, 120_000);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    reg = await import("@/server/training/certificate-register");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 4 });
    today = (await q("SELECT (now() AT TIME ZONE 'UTC')::date::text AS d")).rows[0].d;

    for (const org of [R, B]) {
      const owner = randomUUID();
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        owner,
        `t1110-${run}-owner-${org.slug}`,
        `t1110-${run}-owner-${org.slug}@example.com`,
        "T1110 Owner",
      ]);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T1110 ${org.slug}`, owner],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, owner],
      );
      people[org === R ? "owner" : "ownerB"] = { id: owner, org, role: "owner" };
      for (const [pid, name] of [
        [org.p1, "Paediatrics"],
        [org.p2, "Wound care"],
      ]) {
        await q(
          `INSERT INTO programs (id, organization_id, name, status, certificate_title, certificate_validity_months)
           VALUES ($1,$2,$3,'active','Certificate of Clinical Competence',12)`,
          [pid, org.id, `${name} ${org.slug}`],
        );
      }
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
         VALUES ($1,$2,$3,'K', current_date - 1000, current_date + 30, 'active')`,
        [org.cohort, org.id, org.p1],
      );
    }
    await addPerson("admin", "admin", R);
    await addPerson("coord", "coordinator", R, "T1110 Coordinator Casey");
    await addPerson("assessor", "assessor", R);
    await addPerson("coordB", "coordinator", B);

    await learner(R, "alice", "Alice Able");
    await learner(R, "bob", "Bob Baker");
    await learner(R, "carol", "Carol Cole");
    await learner(R, "dave", "Dave Dunn");
    await learner(R, "erin", "Erin Eve");
    await learner(R, "frank", "Frank Fox");
    await learner(R, "gina", "Gina Gold");
    await learner(B, "bella", "Bella B");

    C.validFar = await certificate(R, {
      learner: "alice",
      program: R.p1,
      issued: "2025-01-15 10:00+00",
      expires: "200 days",
    });
    C.exp30 = await certificate(R, {
      learner: "bob",
      program: R.p1,
      issued: "2025-02-20 10:00+00",
      expires: "10 days",
    });
    C.exp60 = await certificate(R, {
      learner: "carol",
      program: R.p2,
      issued: "2025-03-05 10:00+00",
      expires: "45 days",
    });
    C.exp90 = await certificate(R, {
      learner: "alice",
      program: R.p2,
      issued: "2025-04-01 10:00+00",
      expires: "80 days",
    });
    C.expired = await certificate(R, {
      learner: "dave",
      program: R.p1,
      issued: "2024-05-01 10:00+00",
      expires: "-5 days",
    });
    // Revoked with an expiry 10 days away: must NEVER appear as valid or expiring.
    C.revoked = await certificate(R, {
      learner: "erin",
      program: R.p1,
      issued: "2025-05-10 10:00+00",
      expires: "10 days",
      revoked: true,
    });
    C.noExpiry = await certificate(R, {
      learner: "bob",
      program: R.p2,
      issued: "2025-06-30 23:30+00",
      expires: null,
    });
    // Revoked without expiry: must NOT appear under "no expiry date".
    C.revokedNoExpiry = await certificate(R, {
      learner: "frank",
      program: R.p2,
      issued: "2025-07-01 00:30+00",
      expires: null,
      revoked: true,
    });
    // Two with the SAME issue time: the id decides their order.
    C.tieA = await certificate(R, {
      learner: "gina",
      program: R.p1,
      issued: "2025-08-01 09:00+00",
      expires: null,
    });
    C.tieB = await certificate(R, {
      learner: "gina",
      program: R.p1,
      issued: "2025-08-01 09:00+00",
      expires: null,
    });
    C.other = await certificate(B, {
      learner: "bella",
      program: B.p1,
      issued: "2025-03-01 10:00+00",
      expires: "10 days",
    });
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[R.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t1110-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
    await releaseExpiryJobLock?.();
  });

  // ---------------------------------------------------------------- structure and security
  it("trusted functions: helper-role owner, SECURITY DEFINER, fixed search_path, app EXECUTE, no PUBLIC", async () => {
    const { rows } = await q(
      `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
              p.proacl::text AS acl,
              has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'app'
          AND p.proname IN ('certificate_register', 'certificate_detail', 'certificate_history',
                            'my_certificates')
        ORDER BY p.proname`,
    );
    expect(rows.map((r) => r.proname)).toEqual([
      "certificate_detail",
      "certificate_history",
      "certificate_register",
      "my_certificates",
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
    // No new table privileges for the app role (still no UPDATE / code / reason access).
    const priv = await q(
      `SELECT has_table_privilege('credentialtrack_app', 'public.certificates', 'UPDATE') AS u,
              has_column_privilege('credentialtrack_app', 'public.certificates', 'verification_code', 'SELECT') AS code,
              has_column_privilege('credentialtrack_app', 'public.certificates', 'revocation_reason', 'SELECT') AS reason`,
    );
    expect(priv.rows[0]).toEqual({ u: false, code: false, reason: false });
    // The register's default order has an index.
    expect(
      (await q("SELECT 1 FROM pg_indexes WHERE indexname = 'certificates_org_issued_idx'"))
        .rowCount,
    ).toBe(1);
  });

  // ---------------------------------------------------------------- filters
  describe("register filters (in PostgreSQL)", () => {
    it("all: every certificate of the organization, never another organization's", async () => {
      const rows = await register("coord");
      expect(sorted(rows)).toEqual(
        set(
          "validFar",
          "exp30",
          "exp60",
          "exp90",
          "expired",
          "revoked",
          "noExpiry",
          "revokedNoExpiry",
          "tieA",
          "tieB",
        ),
      );
      expect(ids(rows)).not.toContain(C.other.id);
      expect(rows[0].total_count).toBe(10);
      for (const r of rows) {
        expect(Object.keys(r)).not.toContain("verification_code");
        expect(Object.keys(r)).not.toContain("revocation_reason");
      }
    });

    it("each status - and revoked certificates never appear as valid, expiring or no-expiry", async () => {
      const expect_ = async (status: string, keys: string[]) =>
        expect(sorted(await register("coord", { status })), status).toEqual(set(...keys));
      await expect_("valid", ["validFar", "exp30", "exp60", "exp90", "noExpiry", "tieA", "tieB"]);
      await expect_("expiring_30", ["exp30"]);
      await expect_("expiring_60", ["exp30", "exp60"]);
      await expect_("expiring_90", ["exp30", "exp60", "exp90"]);
      await expect_("expired", ["expired"]);
      await expect_("revoked", ["revoked", "revokedNoExpiry"]);
      await expect_("no_expiry", ["noExpiry", "tieA", "tieB"]);
      const states = Object.fromEntries(
        (await register("coord")).map((r) => [r.certificate_id, r.state]),
      );
      expect(states[C.revoked.id]).toBe("revoked");
      expect(states[C.expired.id]).toBe("expired");
      expect(states[C.exp30.id]).toBe("valid");
    });

    it("program, learner (name or email) and number search", async () => {
      expect(sorted(await register("coord", { program: R.p2 }))).toEqual(
        set("exp60", "exp90", "noExpiry", "revokedNoExpiry"),
      );
      expect(sorted(await register("coord", { program: B.p1 }))).toEqual([]); // other tenant's
      expect(sorted(await register("coord", { learner: "  ALICE " }))).toEqual(
        set("validFar", "exp90"),
      );
      expect(sorted(await register("coord", { learner: `t1110-${run}-bob@` }))).toEqual(
        set("exp30", "noExpiry"),
      );
      expect(sorted(await register("coord", { number: C.exp60.number.toLowerCase() }))).toEqual(
        set("exp60"),
      );
      expect(sorted(await register("coord", { number: C.other.number }))).toEqual([]);
      // LIKE wildcards are literal: they match nothing here (unescaped they would match all).
      for (const wildcard of ["%", "_", "\\", "%%", "_l_"]) {
        expect(await register("coord", { learner: wildcard }), wildcard).toEqual([]);
        expect(await register("coord", { number: wildcard }), wildcard).toEqual([]);
      }
      // Blank search = no filter.
      expect(await register("coord", { learner: "   " })).toHaveLength(10);
    });

    it("issue and expiry date ranges are inclusive UTC days", async () => {
      expect(
        sorted(await register("coord", { issuedFrom: "2025-03-05", issuedTo: "2025-06-30" })),
      ).toEqual(set("exp60", "exp90", "revoked", "noExpiry"));
      expect(
        sorted(await register("coord", { issuedFrom: "2025-03-06", issuedTo: "2025-06-29" })),
      ).toEqual(set("exp90", "revoked"));
      expect(sorted(await register("coord", { issuedFrom: "2025-08-01" }))).toEqual(
        set("tieA", "tieB"),
      );
      expect(sorted(await register("coord", { issuedTo: "2024-12-31" }))).toEqual(set("expired"));
      // Expiry range: certificates without an expiry are left out.
      expect(
        sorted(await register("coord", { expiresFrom: plusDays(1), expiresTo: plusDays(50) })),
      ).toEqual(set("exp30", "exp60", "revoked"));
      expect(sorted(await register("coord", { expiresTo: plusDays(-1) }))).toEqual(set("expired"));
    });

    it("combined filters narrow each other", async () => {
      expect(
        sorted(await register("coord", { status: "valid", program: R.p1, learner: "alice" })),
      ).toEqual(set("validFar"));
      expect(
        sorted(
          await register("coord", {
            status: "expiring_90",
            program: R.p2,
            issuedFrom: "2025-03-10",
          }),
        ),
      ).toEqual(set("exp90"));
      expect(await register("coord", { status: "revoked", learner: "alice" })).toEqual([]);
    });

    it("invalid input is refused by the database too (22023), whatever the caller sends", async () => {
      for (const [f, message] of [
        [{ status: "bogus" }, "Unknown certificate filter"],
        [{ status: "valid'; --" }, "Unknown certificate filter"],
        [{ sort: "id" }, "Unknown certificate sort"],
        [{ limit: 0 }, "Invalid page"],
        [{ limit: 101 }, "Invalid page"],
        [{ offset: -1 }, "Invalid page"],
        [{ offset: 100001 }, "Invalid page"],
        [{ issuedFrom: "2025-02-01", issuedTo: "2025-01-01" }, "Invalid date range"],
        [{ expiresFrom: "2025-02-01", expiresTo: "2025-01-01" }, "Invalid date range"],
        [{ learner: "x".repeat(101) }, "Search text is too long"],
        [{ number: "x".repeat(41) }, "Search text is too long"],
      ] as [Filters, string][]) {
        expect(await refusal("coord", f), JSON.stringify(f)).toEqual({ code: "22023", message });
      }
    });
  });

  // ---------------------------------------------------------------- order and paging
  describe("sorting and pagination", () => {
    it("default order: newest issue first, the id breaks ties", async () => {
      const rows = await register("coord");
      const expected = [
        "tieA",
        "tieB",
        "revokedNoExpiry",
        "noExpiry",
        "revoked",
        "exp90",
        "exp60",
        "exp30",
        "validFar",
        "expired",
      ];
      const [first, second] = [C.tieA.id, C.tieB.id].sort();
      expect(ids(rows)).toEqual([first, second, ...expected.slice(2).map((k) => C[k].id)]);
      // Repeating the query gives the same order.
      expect(ids(await register("coord"))).toEqual(ids(rows));
    });

    it("other sorts: oldest first, expiry (no expiry last), number, holder", async () => {
      const asc = ids(await register("coord", { sort: "issued_asc" }));
      expect(asc[0]).toBe(C.expired.id);
      expect(asc.at(-1)).toBe([C.tieA.id, C.tieB.id].sort()[1]);
      const byExpiry = await register("coord", { sort: "expiry_asc" });
      const times = byExpiry.map((r) => (r.expires_at ? new Date(r.expires_at).getTime() : null));
      const firstNull = times.indexOf(null);
      expect(firstNull).toBe(6); // 6 with an expiry date, then the 4 without
      expect(times.slice(firstNull).every((t) => t === null)).toBe(true);
      const dated = times.slice(0, firstNull) as number[];
      expect([...dated].sort((a, b) => a - b)).toEqual(dated);
      const numbers = (await register("coord", { sort: "number_asc" })).map(
        (r) => r.certificate_number,
      );
      expect([...numbers].sort()).toEqual(numbers);
      const holders = (await register("coord", { sort: "holder_asc" })).map((r) => r.holder_name);
      expect(holders[0]).toBe("Alice Able");
      expect(holders.at(-1)).toBe("Gina Gold");
    });

    it("pages: no gaps or duplicates, total on every page, past the end is empty", async () => {
      const all = ids(await register("coord"));
      const seen: string[] = [];
      for (let page = 0; page < 4; page++) {
        const rows = await register("coord", { limit: 3, offset: page * 3 });
        expect(rows.length).toBe(page < 3 ? 3 : 1);
        for (const r of rows) expect(r.total_count).toBe(10);
        seen.push(...ids(rows));
      }
      expect(seen).toEqual(all);
      expect(await register("coord", { limit: 3, offset: 12 })).toEqual([]);
      expect(await register("coord", { limit: 100 })).toHaveLength(10);
    });

    it("service: validated query, page metadata, the maximum page size", async () => {
      const base = { ...reg.DEFAULT_REGISTER_QUERY, pageSize: 4 };
      const p1 = await reg.getCertificateRegister(actor("coord"), base, { summary: true });
      expect(p1.items).toHaveLength(4);
      expect(p1).toMatchObject({ total: 10, hasNext: true, hasPrevious: false });
      expect(p1.summary).toMatchObject({ expired: 1, revoked: 2, within30: 1, noExpiry: 3 });
      const p3 = await reg.getCertificateRegister(actor("coord"), { ...base, page: 3 });
      expect(p3.items).toHaveLength(2);
      expect(p3).toMatchObject({ hasNext: false, hasPrevious: true, summary: null });
      expect(p3.items[0]).toMatchObject({
        holderName: expect.any(String),
        programName: expect.any(String),
      });
      await expect(
        reg.getCertificateRegister(actor("coord"), { ...base, pageSize: 101 }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(
        reg.getCertificateRegister(actor("coord"), { ...base, status: "nope" as "all" }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    });
  });

  // ---------------------------------------------------------------- who may see the register
  describe("access and tenant isolation", () => {
    it("owner, admin and coordinator see the register; assessors and learners are refused", async () => {
      for (const who of ["owner", "admin", "coord"]) {
        expect(await register(who), who).toHaveLength(10);
      }
      for (const who of ["assessor", "alice"]) {
        expect(await refusal(who), who).toEqual({
          code: "42501",
          message: "Only coordinators, admins and owners can view the certificate register",
        });
      }
      for (const who of ["assessor", "alice"]) {
        await expect(
          reg.getCertificateRegister(actor(who), reg.DEFAULT_REGISTER_QUERY),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
    });

    it("another organization: its coordinator sees only its own; naming R returns nothing", async () => {
      expect(ids(await register("coordB"))).toEqual([C.other.id]);
      expect(await register("coordB", { org: R.id })).toEqual([]);
      expect(await refusal(null)).toEqual({ rows: 0 }); // no session
    });

    it("detail and history: managers of the organization only", async () => {
      for (const who of ["assessor", "alice"]) {
        await expect(reg.getCertificateDetail(actor(who), C.validFar.id)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        await expect(
          asApp(who, (db) =>
            db.query("SELECT * FROM app.certificate_detail($1, $2)", [R.id, C.validFar.id]),
          ),
        ).rejects.toMatchObject({ code: "42501" });
        await expect(
          asApp(who, (db) =>
            db.query("SELECT * FROM app.certificate_history($1, $2)", [R.id, C.validFar.id]),
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }
      // Another organization's certificate, an unknown id, a malformed id: all simply null.
      expect(await reg.getCertificateDetail(actor("coord"), C.other.id)).toBeNull();
      expect(await reg.getCertificateDetail(actor("coord"), randomUUID())).toBeNull();
      expect(await reg.getCertificateDetail(actor("coord"), "not-an-id")).toBeNull();
      expect(await reg.getCertificateDetail(actor("coordB"), C.validFar.id)).toBeNull();
      expect(
        await asApp("coordB", (db) =>
          db
            .query("SELECT * FROM app.certificate_history($1, $2)", [B.id, C.validFar.id])
            .then((r) => r.rows),
        ),
      ).toEqual([]);
    });
  });

  // ---------------------------------------------------------------- detail and history
  describe("certificate detail and history", () => {
    it("details, revocation (with the reason, managers only) and the safe history", async () => {
      const c = await certificate(R, {
        learner: "carol",
        program: R.p1,
        issued: "2025-09-01 10:00+00",
        expires: "300 days",
      });
      // A system event (no actor) and an unrelated event on the same id that must not show.
      await q(
        `INSERT INTO audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
         VALUES ($1, NULL, 'certificate.expiring_soon', 'certificate', $2, '{"secret":"x"}'),
                ($1, NULL, 'membership.role_changed', 'certificate', $2, '{}'),
                ($3, NULL, 'certificate.expired', 'certificate', $2, '{}')`,
        [R.id, c.id, B.id],
      );
      await asApp("coord", async (db) => {
        await db.query("SELECT * FROM app.revoke_certificate($1, $2, $3)", [
          R.id,
          c.id,
          "Recorded against the wrong program",
        ]);
        await db.query("COMMIT");
      });
      const d = await reg.getCertificateDetail(actor("admin"), c.id);
      expect(d).toMatchObject({
        id: c.id,
        number: c.number,
        holderName: "Carol Cole",
        state: "revoked",
        requirementCount: 1,
        documentCreatedAt: null,
        revocation: {
          revokedByName: "T1110 Coordinator Casey",
          reason: "Recorded against the wrong program",
        },
      });
      expect(d!.history.map((h) => [h.action, h.actorName])).toEqual([
        ["certificate.expiring_soon", null],
        ["certificate.revoked", "T1110 Coordinator Casey"],
      ]);
      const text = JSON.stringify(d);
      const code = (await q("SELECT verification_code FROM certificates WHERE id = $1", [c.id]))
        .rows[0].verification_code;
      expect(text).not.toContain(code);
      expect(text).not.toContain("secret");
    });
  });

  // ---------------------------------------------------------------- the learner's own list
  describe("a learner's own certificates (app.my_certificates)", () => {
    it("only the learner's own, newest first, with the state and the download permission", async () => {
      const mine = await reg.listMyOrgCertificates(actor("alice"));
      expect(mine.map((c) => c.id)).toEqual([C.exp90.id, C.validFar.id]);
      expect(mine.every((c) => c.canDownload && c.state === "valid")).toBe(true);
      expect(mine[0]).toMatchObject({
        number: C.exp90.number,
        title: "Certificate of Clinical Competence",
        expiryWindow: 90,
      });
      expect(mine[0].programName).toContain("Wound care");
      expect(JSON.stringify(mine)).not.toMatch(/verification|storage/i);

      const erin = await reg.listMyOrgCertificates(actor("erin"));
      expect(erin).toHaveLength(1);
      expect(erin[0]).toMatchObject({ state: "revoked", canDownload: false });
      expect(erin[0].revokedAt).toBeInstanceOf(Date);

      const dave = await reg.listMyOrgCertificates(actor("dave"));
      expect(dave[0]).toMatchObject({ state: "expired", canDownload: true });
    });

    it("no certificates -> empty; staff have no 'own' list; other tenants see nothing", async () => {
      await addPerson("newbie", "learner", R, "New Learner");
      expect(await reg.listMyOrgCertificates(actor("newbie"))).toEqual([]);
      await expect(reg.listMyOrgCertificates(actor("coord"))).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      // Directly: a coordinator gets nothing (none are theirs); naming another org: nothing.
      const direct = (who: string, org: string) =>
        asApp(who, (db) =>
          db.query("SELECT * FROM app.my_certificates($1)", [org]).then((r) => r.rows),
        );
      expect(await direct("coord", R.id)).toEqual([]);
      expect(await direct("alice", B.id)).toEqual([]);
      expect(ids(await direct("bella", B.id))).toEqual([C.other.id]);
    });

    it("a learner whose membership is no longer active sees nothing", async () => {
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q("UPDATE memberships SET status = 'disabled' WHERE user_id = $1", [people.gina.id]);
      await q("COMMIT");
      try {
        expect(
          await asApp("gina", (db) =>
            db.query("SELECT * FROM app.my_certificates($1)", [R.id]).then((r) => r.rows),
          ),
        ).toEqual([]);
      } finally {
        await q("BEGIN");
        await q("SET LOCAL session_replication_role = replica");
        await q("UPDATE memberships SET status = 'active' WHERE user_id = $1", [people.gina.id]);
        await q("COMMIT");
      }
    });
  });
});
