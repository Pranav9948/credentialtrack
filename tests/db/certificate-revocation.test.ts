import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, acquireExpiryJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 11.9: certificate revocation (drizzle/0033_certificate_revocation.sql and
 * src/server/training/certificates.ts revokeCertificate / listCertificateRevocations).
 *
 * Certificates are prepared by the test administrator (triggers disabled for the fixture rows
 * only - issuance is covered by Stage 11.6); every revocation goes through the real trusted
 * function app.revoke_certificate as the application role, or through the real service.
 * Concurrency uses real, separate database connections and waits for PostgreSQL to report the
 * lock wait (no sleeps as synchronisation).
 */
describe.skipIf(!hasTestDatabase)("certificate revocation (real database)", () => {
  let cert: typeof import("@/server/training/certificates");
  let verification: typeof import("@/server/training/certificate-verification");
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
    slug: `t119-${run}-${x}`,
    program: randomUUID(),
    cohort: randomUUID(),
  });
  const A = mkOrg("a");
  const B = mkOrg("b");
  const people: Record<string, { id: string; org: Org; role: Role }> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const REASON = "Issued to the wrong learner";

  const actor = (who: string) => ({
    user: { id: people[who].id },
    org: { id: people[who].org.id },
    role: people[who].role,
  });

  async function addPerson(who: string, role: Role, org: Org, name = `T119 ${who}`) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t119-${run}-${who}`,
      `t119-${run}-${who}@example.com`,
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
  /** A valid certificate for a new learner; `expires` is an SQL interval from now() or null. */
  async function certificate(org: Org, expires: string | null = "200 days") {
    const who = `l${++n}`;
    const user = randomUUID();
    const enrollment = randomUUID();
    const id = randomUUID();
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        user,
        `t119-${run}-${who}`,
        `t119-${run}-${who}@example.com`,
        `T119 Learner ${n}`,
      ]);
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'learner', now() - interval '3 years')",
        [org.id, user],
      );
      await q(
        "INSERT INTO enrollments (id, organization_id, cohort_id, user_id, created_at) VALUES ($1,$2,$3,$4, now() - interval '3 years')",
        [enrollment, org.id, org.cohort, user],
      );
      await q(
        `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                   certificate_number, verification_code, title, issued_at,
                                   expires_at, status, requirements_snapshot)
         VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
                 'Certificate of Clinical Competence', now() - interval '2 years',
                 CASE WHEN $6::text IS NULL THEN NULL ELSE now() + $6::interval END,
                 'valid', '{"version":1,"requirements":[{"kind":"course"}]}'::jsonb)`,
        [id, org.id, enrollment, user, org.program, expires],
      );
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
    people[who] = { id: user, org, role: "learner" };
    return { id, who, enrollment };
  }

  /** Everything about a certificate, as stored (administrator view). */
  const row = (id: string) =>
    q(
      `SELECT id, organization_id, enrollment_id, learner_user_id, program_id, certificate_number,
              verification_code, title, issued_at, expires_at, status::text AS status,
              requirements_snapshot, revoked_at, revoked_by_user_id, revocation_reason
         FROM certificates WHERE id = $1`,
      [id],
    ).then((r) => r.rows[0]);
  const revokedAudit = (id: string) =>
    q(
      `SELECT organization_id, actor_user_id, action, target_type, target_id, details
         FROM audit_events WHERE action = 'certificate.revoked' AND target_id = $1`,
      [id],
    ).then((r) => r.rows);

  /** One application-role transaction (rolled back unless `commit`). */
  async function asApp<T>(
    who: string | null,
    fn: (db: pg.PoolClient) => Promise<T>,
    { commit = false } = {},
  ) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (who) {
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [people[who].id, people[who].org.id],
        );
      }
      const result = await fn(db);
      await db.query(commit ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      db.release();
    }
  }
  /** app.revoke_certificate as `who` (committed on success). */
  const revoke = (who: string, certificateId: string, reason: unknown = REASON, org?: string) =>
    asApp(
      who,
      (db) =>
        db
          .query("SELECT * FROM app.revoke_certificate($1, $2, $3)", [
            org ?? people[who].org.id,
            certificateId,
            reason,
          ])
          .then((r) => r.rows),
      { commit: true },
    );
  const refusal = (who: string | null, certificateId: string, reason: unknown = REASON) =>
    asApp(who, (db) =>
      db.query("SELECT * FROM app.revoke_certificate($1, $2, $3)", [
        who ? people[who].org.id : A.id,
        certificateId,
        reason,
      ]),
    ).then(
      () => null,
      (e: { code?: string; message?: string }) => ({ code: e.code, message: e.message }),
    );

  /** A separate application-role connection holding an open transaction. */
  async function session(who: string) {
    const c = new pg.Client({ connectionString: TEST_DB.app });
    await c.connect();
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
      [people[who].id, people[who].org.id],
    );
    const pid: number = (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    return {
      c,
      pid,
      commit: () => c.query("COMMIT"),
      end: async () => {
        await c.query("ROLLBACK").catch(() => {});
        await c.end();
      },
    };
  }
  /** Resolves once PostgreSQL reports the backend waiting for a lock. */
  async function blockedOnLock(pid: number) {
    for (let i = 0; i < 200; i++) {
      const { rows } = await q("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [
        pid,
      ]);
      if (rows[0]?.wait_event_type === "Lock") return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`backend ${pid} never waited for a lock`);
  }
  type Settled = {
    rows: Record<string, unknown>[];
    error: null | { code?: string; message?: string };
  };
  const settle = (p: Promise<pg.QueryResult>): Promise<Settled> =>
    p.then(
      (r) => ({ rows: r.rows, error: null }),
      (error: { code?: string; message?: string }) => ({ rows: [], error }),
    );

  const silentLog = { info() {}, warn() {}, error() {} };
  const runJob = () => job.runExpiryFlagging(job.createPgExpiryStore(appPool), silentLog);
  const flagsOf = (id: string) =>
    q(
      "SELECT flag::text AS flag FROM certificate_expiry_flags WHERE certificate_id = $1 ORDER BY flag",
      [id],
    ).then((r) => r.rows.map((x) => x.flag));

  // The expiry job is global: never run it at the same time as another test file that does
  // (see acquireExpiryJobLock). Held for the whole file.
  let releaseExpiryJobLock: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    releaseExpiryJobLock = await acquireExpiryJobLock();
    process.env.DATABASE_URL = TEST_DB.app;
    cert = await import("@/server/training/certificates");
    verification = await import("@/server/training/certificate-verification");
    job = await import("@/lambda/certificate-expiry");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 4 });

    for (const org of [A, B]) {
      const owner = randomUUID();
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        owner,
        `t119-${run}-owner-${org.slug}`,
        `t119-${run}-owner-${org.slug}@example.com`,
        "T119 Owner",
      ]);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T119 ${org.slug}`, owner],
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
    await addPerson("coord", "coordinator", A, "T119 Coordinator Casey");
    await addPerson("coord2", "coordinator", A);
    await addPerson("assessor", "assessor", A);
    await addPerson("coordB", "coordinator", B);
    // Process everything already pending, so job runs below only see our certificates.
    await runJob();
  }, 120_000); // may wait for the other expiry-job test file (acquireExpiryJobLock)

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t119-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
    await releaseExpiryJobLock?.();
  });

  // ---------------------------------------------------------------- structure and security
  describe("functions, privileges and constraints", () => {
    it("trusted functions: helper-role owner, SECURITY DEFINER, fixed search_path, app EXECUTE, no PUBLIC", async () => {
      const { rows } = await q(
        `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
                p.proacl::text AS acl,
                has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname IN ('revoke_certificate', 'certificate_revocations')
          ORDER BY p.proname`,
      );
      expect(rows.map((r) => r.proname)).toEqual(["certificate_revocations", "revoke_certificate"]);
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

    it("the app role still cannot change certificates directly or read the reason", async () => {
      const { rows } = await q(
        `SELECT has_table_privilege('credentialtrack_app', 'public.certificates', 'UPDATE') AS u,
                has_table_privilege('credentialtrack_app', 'public.certificates', 'INSERT') AS i,
                has_table_privilege('credentialtrack_app', 'public.certificates', 'DELETE') AS d,
                has_column_privilege('credentialtrack_app', 'public.certificates', 'revocation_reason', 'SELECT') AS reason,
                has_column_privilege('credentialtrack_app', 'public.certificates', 'verification_code', 'SELECT') AS code`,
      );
      expect(rows[0]).toEqual({ u: false, i: false, d: false, reason: false, code: false });
      const c = await certificate(A);
      await expect(
        asApp("coord", (db) =>
          db.query("UPDATE certificates SET status = 'revoked' WHERE id = $1", [c.id]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        asApp("coord", (db) =>
          db.query("SELECT revocation_reason FROM certificates WHERE id = $1", [c.id]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      expect((await row(c.id)).status).toBe("valid");
    });

    it("the table constraint rejects malformed reasons on any path (direct insert and update)", async () => {
      const bad = ["", "abcd", " leading", "trailing ", "two\nlines", "tab\there", "x".repeat(501)];
      for (const reason of bad) {
        const c = await certificate(A);
        await q("BEGIN");
        try {
          await q("SELECT set_config('app.user_id', $1, true)", [people.coord.id]);
          await expect(
            q("UPDATE certificates SET status = 'revoked', revocation_reason = $2 WHERE id = $1", [
              c.id,
              reason,
            ]),
            JSON.stringify(reason),
          ).rejects.toMatchObject({ code: "23514" });
        } finally {
          await q("ROLLBACK");
        }
        expect((await row(c.id)).status).toBe("valid");
      }
      // A direct insert (triggers disabled) is still bound by the constraint.
      const c = await certificate(A);
      await q("BEGIN");
      try {
        await q("SET LOCAL session_replication_role = replica");
        await expect(
          q(
            `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                       certificate_number, verification_code, title, issued_at,
                                       expires_at, status, requirements_snapshot, revoked_at,
                                       revocation_reason)
             SELECT gen_random_uuid(), organization_id, enrollment_id, learner_user_id, program_id,
                    app.new_certificate_number(now()), app.new_certificate_code(), title, issued_at,
                    expires_at, 'revoked', requirements_snapshot, now(), 'bad' || chr(10) || 'reason'
               FROM certificates WHERE id = $1`,
            [c.id],
          ),
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "certificates_revocation_reason_format",
        });
      } finally {
        await q("ROLLBACK");
      }
    });
  });

  // ---------------------------------------------------------------- who may revoke
  describe("authorization and tenant isolation", () => {
    for (const who of ["owner", "admin", "coord"]) {
      it(`${who} can revoke; who and when are stamped by the database`, async () => {
        const c = await certificate(A);
        const before = await row(c.id);
        const rows = await revoke(who, c.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          certificate_id: c.id,
          certificate_number: before.certificate_number,
        });
        const after = await row(c.id);
        expect(after).toMatchObject({
          status: "revoked",
          revoked_by_user_id: people[who].id,
          revocation_reason: REASON,
        });
        expect(after.revoked_at).toEqual(rows[0].revoked_at);
      });
    }

    it("assessors and learners are refused (the learner's own certificate too)", async () => {
      const c = await certificate(A);
      for (const who of ["assessor", c.who]) {
        expect(await refusal(who, c.id), who).toEqual({
          code: "42501",
          message: "Only coordinators, admins and owners can revoke certificates",
        });
      }
      expect((await row(c.id)).status).toBe("valid");
      expect(await revokedAudit(c.id)).toEqual([]);
    });

    it("another organization's certificate: nothing happens (no rows), with either org id", async () => {
      const c = await certificate(B);
      expect(await revoke("coord", c.id)).toEqual([]); // own org id, foreign certificate
      // Claiming the other organization while the session belongs to A: refused by the
      // session check (no rows), and B's coordinator role is not borrowed.
      expect(await revoke("coord", c.id, REASON, B.id)).toEqual([]);
      expect((await row(c.id)).status).toBe("valid");
      expect(await revokedAudit(c.id)).toEqual([]);
      // B's own coordinator can.
      expect(await revoke("coordB", c.id)).toHaveLength(1);
    });

    it("no session (or a missing/unknown certificate): no rows, nothing changes", async () => {
      const c = await certificate(A);
      expect(await refusal(null, c.id)).toBeNull();
      expect(
        await asApp(null, (db) =>
          db
            .query("SELECT * FROM app.revoke_certificate($1, $2, $3)", [A.id, c.id, REASON])
            .then((r) => r.rows),
        ),
      ).toEqual([]);
      expect(await revoke("coord", randomUUID())).toEqual([]);
      expect((await row(c.id)).status).toBe("valid");
    });

    it("service: clear errors for assessors, learners, bad ids and foreign certificates", async () => {
      const c = await certificate(A);
      const foreign = await certificate(B);
      for (const who of ["assessor", c.who]) {
        await expect(cert.revokeCertificate(actor(who), c.id, REASON)).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "Only coordinators, admins and owners can revoke certificates.",
        });
      }
      await expect(cert.revokeCertificate(actor("coord"), "nope", REASON)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        cert.revokeCertificate(actor("coord"), foreign.id, REASON),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Certificate not found." });
      expect((await row(c.id)).status).toBe("valid");
      expect((await row(foreign.id)).status).toBe("valid");
    });
  });

  // ---------------------------------------------------------------- the reason
  describe("reason validation", () => {
    it("empty, blank, too short, too long and control characters are refused by the database", async () => {
      const c = await certificate(A);
      const length = "A revocation reason must be 5 to 500 characters";
      const control = "A revocation reason cannot contain line breaks or control characters";
      const cases: [unknown, string][] = [
        [null, length],
        ["", length],
        ["      ", length],
        ["abcd", length],
        ["  abcd \n ", length], // trimmed to 4
        ["x".repeat(501), length],
        ["two\nlines here", control],
        ["tab\tinside here", control],
        [`bell${String.fromCharCode(7)}inside`, control],
        [`del${String.fromCharCode(127)}inside`, control],
      ];
      for (const [reason, message] of cases) {
        expect(await refusal("coord", c.id, reason), JSON.stringify(reason)).toEqual({
          code: "23514",
          message,
        });
      }
      expect((await row(c.id)).status).toBe("valid");
      expect(await revokedAudit(c.id)).toEqual([]);
    });

    it("the limits are inclusive and the stored reason is trimmed", async () => {
      const five = await certificate(A);
      await revoke("coord", five.id, "abcde");
      expect((await row(five.id)).revocation_reason).toBe("abcde");
      const max = await certificate(A);
      await revoke("coord", max.id, "y".repeat(500));
      expect((await row(max.id)).revocation_reason).toBe("y".repeat(500));
      const padded = await certificate(A);
      await revoke("coord", padded.id, "  \t Duplicate issue \n ");
      expect((await row(padded.id)).revocation_reason).toBe("Duplicate issue");
    });

    it("service: the same rule with clear messages, before reaching the database", async () => {
      const c = await certificate(A);
      for (const [reason, message] of [
        ["   ", "Please give a reason of 5 to 500 characters."],
        ["x".repeat(501), "Please give a reason of 5 to 500 characters."],
        ["line\nbreak here", "The reason must be a single line of text."],
      ]) {
        await expect(cert.revokeCertificate(actor("coord"), c.id, reason)).rejects.toMatchObject({
          code: "RULE_VIOLATION",
          message,
        });
      }
      expect((await row(c.id)).status).toBe("valid");
    });
  });

  // ---------------------------------------------------------------- lifecycle
  describe("lifecycle: permanent, history preserved", () => {
    it("an expired certificate can be revoked (previousState = expired)", async () => {
      const c = await certificate(A, "-5 days");
      await revoke("coord", c.id);
      expect((await row(c.id)).status).toBe("revoked");
      expect((await revokedAudit(c.id))[0].details.previousState).toBe("expired");
    });

    it("a second revocation is refused and overwrites nothing (reason, actor, time, audit)", async () => {
      const c = await certificate(A);
      await revoke("coord", c.id, "First and correct reason");
      const first = await row(c.id);
      expect(await refusal("admin", c.id, "A different later reason")).toEqual({
        code: "23514",
        message: "This certificate has already been revoked",
      });
      await expect(
        cert.revokeCertificate(actor("owner"), c.id, "Yet another reason"),
      ).rejects.toMatchObject({ code: "CONFLICT", message: cert.ALREADY_REVOKED });
      expect(await row(c.id)).toEqual(first);
      expect(await revokedAudit(c.id)).toHaveLength(1);
    });

    it("there is no way back: even the administrator cannot un-revoke or edit it", async () => {
      const c = await certificate(A);
      await revoke("coord", c.id);
      const before = await row(c.id);
      for (const change of [
        "status = 'valid', revoked_at = NULL, revoked_by_user_id = NULL, revocation_reason = NULL",
        "revocation_reason = 'Rewritten reason'",
        "revoked_at = now() - interval '1 day'",
        "revoked_by_user_id = NULL",
      ]) {
        await expect(
          q(`UPDATE certificates SET ${change} WHERE id = $1`, [c.id]),
          change,
        ).rejects.toThrow("Revoked certificates cannot be changed");
      }
      expect(await row(c.id)).toEqual(before);
    });

    it("number, code, title, dates, snapshot and the stored PDF are unchanged", async () => {
      const c = await certificate(A);
      const key = `${A.id}/${randomUUID()}`;
      await q(
        `INSERT INTO certificate_documents (certificate_id, organization_id, storage_key, sha256, size_bytes)
         VALUES ($1,$2,$3,$4,$5)`,
        [c.id, A.id, key, "a".repeat(64), 1234],
      );
      const before = await row(c.id);
      const doc = (await q("SELECT * FROM certificate_documents WHERE certificate_id = $1", [c.id]))
        .rows;
      await revoke("coord", c.id);
      const after = await row(c.id);
      for (const k of [
        "id",
        "organization_id",
        "enrollment_id",
        "learner_user_id",
        "program_id",
        "certificate_number",
        "verification_code",
        "title",
        "issued_at",
        "expires_at",
        "requirements_snapshot",
      ]) {
        expect(after[k], k).toEqual(before[k]);
      }
      expect(
        (await q("SELECT * FROM certificate_documents WHERE certificate_id = $1", [c.id])).rows,
      ).toEqual(doc);
      // Download policy (Stage 11.7, unchanged): managers still may; the learner no longer.
      const download = (who: string) =>
        asApp(who, (db) =>
          db
            .query("SELECT state, storage_key FROM app.certificate_download($1, $2)", [A.id, c.id])
            .then((r) => r.rows),
        );
      expect(await download("coord")).toEqual([{ state: "revoked", storage_key: key }]);
      expect(await download(c.who)).toEqual([]);
    });

    it("lists keep the revoked certificate; details (who/when/why) only for managers", async () => {
      const c = await certificate(A);
      await revoke("coord", c.id, "Wrong program selected");
      const staffView = await cert.listEnrollmentCertificates(actor("coord"), c.enrollment);
      expect(staffView).toHaveLength(1);
      expect(staffView[0]).toMatchObject({ id: c.id, state: "revoked", status: "revoked" });
      expect(staffView[0].revokedAt).toBeInstanceOf(Date);
      expect(JSON.stringify(staffView)).not.toContain("Wrong program selected");
      const mine = await cert.listMyCertificates(actor(c.who), c.enrollment);
      expect(mine.map((x) => x.state)).toEqual(["revoked"]);
      expect(JSON.stringify(mine)).not.toContain("Wrong program selected");

      const details = await cert.listCertificateRevocations(actor("admin"), c.enrollment);
      expect([...details.keys()]).toEqual([c.id]);
      expect(details.get(c.id)).toEqual({
        revokedAt: staffView[0].revokedAt,
        revokedByName: "T119 Coordinator Casey",
        reason: "Wrong program selected",
      });
      for (const who of ["assessor", c.who]) {
        expect((await cert.listCertificateRevocations(actor(who), c.enrollment)).size).toBe(0);
        // The database refuses too, whatever the caller asks for.
        expect(
          await asApp(who, (db) =>
            db
              .query("SELECT * FROM app.certificate_revocations($1, $2)", [A.id, c.enrollment])
              .then((r) => r.rows),
          ),
        ).toEqual([]);
      }
      // Another organization's coordinator sees nothing.
      expect(
        await asApp("coordB", (db) =>
          db
            .query("SELECT * FROM app.certificate_revocations($1, $2)", [A.id, c.enrollment])
            .then((r) => r.rows),
        ),
      ).toEqual([]);
    });
  });

  // ---------------------------------------------------------------- public verification
  describe("public verification", () => {
    const codeOf = async (id: string) => (await row(id)).verification_code as string;
    const verify = (code: string) =>
      asApp(null, (db) =>
        db.query("SELECT * FROM app.verify_certificate($1)", [code]).then((r) => r.rows),
      );

    it("valid and expired certificates still verify as before", async () => {
      const valid = await certificate(A);
      const expired = await certificate(A, "-1 day");
      expect((await verify(await codeOf(valid.id)))[0]).toMatchObject({
        state: "valid",
        revoked_at: null,
      });
      expect((await verify(await codeOf(expired.id)))[0]).toMatchObject({
        state: "expired",
        revoked_at: null,
      });
    });

    it("revoked: REVOKED with the date, never the reason - even with a future expiry", async () => {
      const c = await certificate(A, "300 days");
      const [r] = await revoke("coord", c.id, "Secret internal reason");
      const code = await codeOf(c.id);
      const rows = await verify(code);
      expect(rows).toHaveLength(1);
      expect(rows[0].state).toBe("revoked");
      expect(rows[0].revoked_at).toEqual(r.revoked_at);
      expect(Object.keys(rows[0])).not.toContain("revocation_reason");
      expect(JSON.stringify(rows)).not.toContain("Secret internal reason");
      const result = await verification.verifyCertificate(code.toLowerCase());
      expect(result).toMatchObject({ state: "revoked", revokedAt: r.revoked_at });
      expect(JSON.stringify(result)).not.toContain("Secret internal reason");
      expect(JSON.stringify(result)).not.toContain(code);
    });

    it("revoked after expiry: still REVOKED (revoked wins over expired)", async () => {
      const c = await certificate(A, "-30 days");
      await revoke("coord", c.id);
      expect((await verify(await codeOf(c.id)))[0].state).toBe("revoked");
    });
  });

  // ---------------------------------------------------------------- audit
  describe("audit", () => {
    it("exactly one certificate.revoked event: actor, safe details, no code, no reason", async () => {
      const c = await certificate(A);
      const [r] = await revoke("coord", c.id, "Confidential mistake details");
      const stored = await row(c.id);
      const events = await revokedAudit(c.id);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        organization_id: A.id,
        actor_user_id: people.coord.id,
        target_type: "certificate",
        target_id: c.id,
      });
      expect(Object.keys(events[0].details).sort()).toEqual([
        "certificateId",
        "certificateNumber",
        "enrollmentId",
        "previousState",
        "revokedAt",
      ]);
      expect(events[0].details).toMatchObject({
        certificateId: c.id,
        certificateNumber: stored.certificate_number,
        enrollmentId: c.enrollment,
        previousState: "valid",
      });
      expect(new Date(events[0].details.revokedAt)).toEqual(r.revoked_at);
      const text = JSON.stringify(events);
      expect(text).not.toContain(stored.verification_code);
      expect(text).not.toContain(stored.verification_code.replace(/-/g, ""));
      expect(text).not.toContain("Confidential mistake details");
    });

    it("if the audit insert fails, nothing is revoked", async () => {
      const c = await certificate(A);
      await q("BEGIN");
      try {
        await q(
          `CREATE FUNCTION pg_temp.t119_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $fn$
           BEGIN
             IF NEW.action = 'certificate.revoked' THEN
               RAISE EXCEPTION 'audit unavailable' USING ERRCODE = 'XX000';
             END IF;
             RETURN NEW;
           END $fn$`,
        );
        await q(
          `CREATE TRIGGER t119_fail_audit BEFORE INSERT ON public.audit_events
             FOR EACH ROW EXECUTE FUNCTION pg_temp.t119_fail_audit()`,
        );
        await q("SET LOCAL ROLE credentialtrack_app");
        await q("SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)", [
          people.coord.id,
          A.id,
        ]);
        await expect(
          q("SELECT * FROM app.revoke_certificate($1, $2, $3)", [A.id, c.id, REASON]),
        ).rejects.toMatchObject({ message: "audit unavailable" });
      } finally {
        await q("ROLLBACK");
      }
      expect((await row(c.id)).status).toBe("valid");
      expect(await revokedAudit(c.id)).toEqual([]);
      // Without the failing trigger it revokes normally.
      expect(await revoke("coord", c.id)).toHaveLength(1);
      expect(await revokedAudit(c.id)).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------- expiry tracking
  describe("expiry tracking interaction", () => {
    const expiryList = (who: string, filter: string) =>
      asApp(who, (db) =>
        db
          .query("SELECT certificate_id FROM app.certificate_expiry_list($1, $2, 100, 0)", [
            people[who].org.id,
            filter,
          ])
          .then((r) => r.rows.map((x) => x.certificate_id)),
      );

    it("revoked certificates leave the expiry lists; existing flags and events are kept", async () => {
      const c = await certificate(A, "20 days");
      await runJob();
      expect(await flagsOf(c.id)).toEqual(["expiring_30"]);
      const events = (
        await q(
          "SELECT count(*)::int AS n FROM audit_events WHERE target_id = $1 AND action = 'certificate.expiring_soon'",
          [c.id],
        )
      ).rows[0].n;
      expect(events).toBe(1);
      expect(await expiryList("coord", "expiring_30")).toContain(c.id);
      expect(await expiryList("coord", "revoked")).not.toContain(c.id);

      await revoke("coord", c.id);
      // Out of every active list; listed under "revoked" only.
      for (const filter of ["expiring_30", "expiring_60", "expiring_90", "expired", "no_expiry"]) {
        expect(await expiryList("coord", filter), filter).not.toContain(c.id);
      }
      expect(await expiryList("coord", "revoked")).toContain(c.id);
      expect(await flagsOf(c.id)).toEqual(["expiring_30"]);
      expect(
        (
          await q(
            "SELECT count(*)::int AS n FROM audit_events WHERE target_id = $1 AND action = 'certificate.expiring_soon'",
            [c.id],
          )
        ).rows[0].n,
      ).toBe(1);
    });

    it("the scheduled job never flags a revoked certificate, now or later (idempotent)", async () => {
      const c = await certificate(A, "45 days");
      await revoke("coord", c.id);
      await runJob();
      expect(await flagsOf(c.id)).toEqual([]);
      // Even once its expiry date has passed.
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q("UPDATE certificates SET expires_at = now() - interval '1 day' WHERE id = $1", [
        c.id,
      ]);
      await q("COMMIT");
      await runJob();
      await runJob();
      expect(await flagsOf(c.id)).toEqual([]);
      expect(
        (
          await q(
            "SELECT count(*)::int AS n FROM audit_events WHERE target_id = $1 AND action IN ('certificate.expiring_soon', 'certificate.expired')",
            [c.id],
          )
        ).rows[0].n,
      ).toBe(0);
    });
  });

  // ---------------------------------------------------------------- concurrency
  describe("concurrency (separate connections)", () => {
    it("two simultaneous revocations: exactly one wins; the other is refused, nothing overwritten", async () => {
      const c = await certificate(A);
      const s1 = await session("coord");
      const s2 = await session("admin");
      try {
        const first = await settle(
          s1.c.query("SELECT * FROM app.revoke_certificate($1, $2, $3)", [
            A.id,
            c.id,
            "The first reason wins",
          ]),
        );
        expect(first.error).toBeNull();
        expect(first.rows).toHaveLength(1);
        const second = settle(
          s2.c.query("SELECT * FROM app.revoke_certificate($1, $2, $3)", [
            A.id,
            c.id,
            "The second reason loses",
          ]),
        );
        await blockedOnLock(s2.pid); // waits for the certificate row lock
        await s1.commit();
        const result = await second;
        expect(result.error).toMatchObject({
          code: "23514",
          message: "This certificate has already been revoked",
        });
      } finally {
        await s1.end();
        await s2.end();
      }
      expect(await row(c.id)).toMatchObject({
        status: "revoked",
        revoked_by_user_id: people.coord.id,
        revocation_reason: "The first reason wins",
      });
      expect(await revokedAudit(c.id)).toHaveLength(1);
    });

    it("expiry job first: it flags (a true fact), the revocation waits and then succeeds", async () => {
      const c = await certificate(A, "10 days");
      const jobSession = await session("coord");
      const revoker = await session("coord2");
      try {
        const flagged = await jobSession.c.query("SELECT * FROM app.flag_certificate_expiry(1000)");
        expect(flagged.rows[0].flagged).toBeGreaterThanOrEqual(1);
        const pending = settle(
          revoker.c.query("SELECT * FROM app.revoke_certificate($1, $2, $3)", [A.id, c.id, REASON]),
        );
        await blockedOnLock(revoker.pid); // FOR UPDATE waits for the job's FOR SHARE lock
        await jobSession.commit();
        const result = await pending;
        expect(result.error).toBeNull();
        expect(result.rows).toHaveLength(1);
        await revoker.commit();
      } finally {
        await jobSession.end();
        await revoker.end();
      }
      expect((await row(c.id)).status).toBe("revoked");
      expect(await flagsOf(c.id)).toEqual(["expiring_30"]);
      expect(await revokedAudit(c.id)).toHaveLength(1);
      await runJob();
      expect(await flagsOf(c.id)).toEqual(["expiring_30"]);
    });

    it("revocation first: the job skips the locked row and never flags it afterwards", async () => {
      const c = await certificate(A, "10 days");
      const revoker = await session("coord");
      const jobSession = await session("coord2");
      try {
        const r = await revoker.c.query("SELECT * FROM app.revoke_certificate($1, $2, $3)", [
          A.id,
          c.id,
          REASON,
        ]);
        expect(r.rows).toHaveLength(1);
        // The job does not wait (SKIP LOCKED) and does not flag the locked certificate.
        await jobSession.c.query("SELECT * FROM app.flag_certificate_expiry(1000)");
        await jobSession.commit();
        expect(await flagsOf(c.id)).toEqual([]);
        await revoker.commit();
      } finally {
        await revoker.end();
        await jobSession.end();
      }
      await runJob();
      expect(await flagsOf(c.id)).toEqual([]);
      expect((await row(c.id)).status).toBe("revoked");
    });
  });
});
