import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_DB, acquireExpiryJobLock, hasTestDatabase } from "./test-db";

/**
 * Stage 11.7: certificate documents, secure downloads and public verification
 * (drizzle/0031_certificate_documents.sql, src/server/training/certificate-documents.ts,
 * certificate-verification.ts and the download route).
 *
 * Real rows through the real services; certificates are issued with app.issue_certificate.
 * Documents are stored in a temporary local storage folder. Races use separate PostgreSQL
 * connections and wait until PostgreSQL reports the second one blocked on a lock.
 * Revoked/expired certificates are prepared by the test administrator (the revocation stage
 * comes later): revoked through the guard's only allowed change, expired by moving the dates
 * back with triggers disabled.
 */
describe.skipIf(!hasTestDatabase)("certificate documents and verification (real database)", () => {
  type Handler = (req: NextRequest, ctx: unknown) => Promise<Response>;
  let req: typeof import("@/server/training/requirements");
  let comp: typeof import("@/server/training/completions");
  let cert: typeof import("@/server/training/certificates");
  let docs: typeof import("@/server/training/certificate-documents");
  let verify: typeof import("@/server/training/certificate-verification");
  let storageConfig: typeof import("@/server/storage/config");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let route: { GET: Handler };
  let fileRoute: { GET: Handler };
  let LocalFileStorage: typeof import("@/server/storage/local").LocalFileStorage;
  let storage: InstanceType<typeof import("@/server/storage/local").LocalFileStorage>;
  let dir: string;
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Person {
    id: string;
    sub: string;
    email: string;
    name: string;
    org: { id: string; slug: string };
    role: Role;
  }
  const A = { id: randomUUID(), slug: `t117-${run}-a` };
  const B = { id: randomUUID(), slug: `t117-${run}-b` };
  const people: Record<string, Person> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);

  const actor = (who: string) => ({
    user: { id: people[who].id },
    org: { id: people[who].org.id },
    role: people[who].role,
  });

  async function addPerson(who: string, role: Role, org = A, name = `T117 ${who}`) {
    const id = randomUUID();
    const p = {
      id,
      sub: `t117-${run}-${who}`,
      email: `t117-${run}-${who}@example.com`,
      name,
      org,
      role,
    };
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      p.sub,
      p.email,
      name,
    ]);
    // Memberships one year old (enrollments must not predate the membership).
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(
      "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '1 year')",
      [org.id, id, role],
    );
    await q("COMMIT");
    people[who] = p;
  }

  /** A fresh active program (one required course) with one active cohort. */
  async function newProgram(validityMonths: number | null = 12) {
    const p = { id: randomUUID(), cohort: randomUUID(), course: randomUUID() };
    await q(
      `INSERT INTO programs (id, organization_id, name, status, certificate_title,
                             certificate_validity_months)
       VALUES ($1,$2,$3,'active','Certificate of Clinical Competence',$4)`,
      [p.id, A.id, `Program ${p.id.slice(0, 8)}`, validityMonths],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'K', current_date - 30, current_date + 30, 'active')`,
      [p.cohort, A.id, p.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position, status, is_practical)
       VALUES ($1,$2,$3,'Clinical foundations',0,'active',true)`,
      [p.course, A.id, p.id],
    );
    await req.addCourseRequirement(actor("coord"), p.id, p.course);
    return p;
  }

  let learners = 0;
  /** A new learner with an issued certificate. */
  async function certified(name?: string) {
    const p = await newProgram();
    const who = `l${++learners}`;
    await addPerson(who, "learner", A, name);
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      people.owner.id,
      A.id,
    ]);
    const { rows } = await q(
      "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
      [A.id, p.cohort, people[who].id],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
    const e: string = rows[0].id;
    await comp.recordCompletion(actor("coord"), e, { kind: "course", courseId: p.course });
    const issued = await cert.issueCertificate(actor("coord"), e);
    const code: string = (
      await q("SELECT verification_code FROM certificates WHERE id = $1", [issued.id])
    ).rows[0].verification_code;
    return { who, e, id: issued.id, number: issued.number, code };
  }

  const revoke = (id: string) =>
    q(
      "UPDATE certificates SET status = 'revoked', revocation_reason = 'Test revocation' WHERE id = $1",
      [id],
    );
  /** Moves a certificate's dates back so it has expired (test administrator only). */
  async function expire(id: string) {
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(
      `UPDATE certificates SET issued_at = now() - interval '2 years',
                               expires_at = now() - interval '1 year' WHERE id = $1`,
      [id],
    );
    await q("COMMIT");
  }

  /** One application-role transaction (rolled back unless `commit`). */
  async function asApp<T>(
    who: string | null,
    fn: (db: pg.PoolClient) => Promise<T>,
    orgId?: string,
    commit = false,
  ): Promise<T> {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (who) {
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [people[who].id, orgId ?? people[who].org.id],
        );
      }
      const result = await fn(db);
      if (commit) await db.query("COMMIT");
      return result;
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  const downloadRow = (who: string, certificateId: string, orgId?: string) =>
    asApp(
      who,
      (db) =>
        db
          .query("SELECT * FROM app.certificate_download($1, $2)", [
            orgId ?? people[who].org.id,
            certificateId,
          ])
          .then((r) => r.rows),
      orgId,
    );
  const documentOf = (certificateId: string) =>
    q("SELECT * FROM certificate_documents WHERE certificate_id = $1", [certificateId]).then(
      (r) => r.rows,
    );
  const auditOf = (certificateId: string) =>
    q(
      "SELECT action, actor_user_id, details FROM audit_events WHERE target_type = 'certificate' AND target_id = $1 ORDER BY created_at, action",
      [certificateId],
    ).then((r) => r.rows);

  /** A held (uncommitted) application-role transaction on its own connection. */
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

  async function cookieFor(who: string) {
    const p = people[who];
    const c = await helpers.sessionCookie(
      helpers.makeSession({ user: { sub: p.sub, email: p.email, name: p.name, dbUserId: p.id } }),
    );
    return `ct_session=${c.ct_session}`;
  }
  async function callRoute(who: string | null, certificateId: string, slug = A.slug) {
    const headers = new Headers();
    if (who) headers.set("cookie", await cookieFor(who));
    const request = new NextRequest(
      `http://localhost:3000/org/${slug}/certificates/${certificateId}/download`,
      { headers },
    );
    return route.GET(request, { params: Promise.resolve({ slug, certificateId }) });
  }
  /** Follows a local download link and returns the bytes. */
  async function fetchLink(url: string) {
    const token = url.split("/api/files/local/")[1];
    const res = await fileRoute.GET(new NextRequest(`http://localhost:3000${url}`), {
      params: Promise.resolve({ token }),
    });
    return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
  }
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

  // This file commits expired certificates, which the global expiry job (run by two other test
  // files) picks up. The job locks a certificate, then needs its organization row (foreign keys);
  // the clean-up below locks the organization, then its certificates (cascade): a deadlock.
  // Holding the expiry-job lock for the whole file keeps the two apart. Its own step: it only
  // waits its turn; the real setup keeps the default time limit.
  let releaseExpiryJobLock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    releaseExpiryJobLock = await acquireExpiryJobLock();
  }, 120_000);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    req = await import("@/server/training/requirements");
    comp = await import("@/server/training/completions");
    cert = await import("@/server/training/certificates");
    docs = await import("@/server/training/certificate-documents");
    verify = await import("@/server/training/certificate-verification");
    storageConfig = await import("@/server/storage/config");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    ({ LocalFileStorage } = await import("@/server/storage/local"));
    route =
      (await import("@/app/org/[slug]/certificates/[certificateId]/download/route")) as unknown as {
        GET: Handler;
      };
    fileRoute = (await import("@/app/api/files/local/[token]/route")) as unknown as {
      GET: Handler;
    };
    dir = await mkdtemp(path.join(tmpdir(), "ct-certificates-"));
    storage = new LocalFileStorage({ rootDir: "files", secret: "c".repeat(40), cwd: dir });
    storageConfig.setFileStorageForTests(storage);

    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 4 });

    const ownerA = randomUUID();
    const ownerB = randomUUID();
    for (const [id, who] of [
      [ownerA, "owner"],
      [ownerB, "ownerB"],
    ]) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        id,
        `t117-${run}-${who}`,
        `t117-${run}-${who}@example.com`,
        `T117 ${who}`,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES
         ($1,$2,'T117 Organization A',$5), ($3,$4,'T117 Organization B',$6)`,
      [A.id, A.slug, B.id, B.slug, ownerA, ownerB],
    );
    for (const [id, who, org] of [
      [ownerA, "owner", A],
      [ownerB, "ownerB", B],
    ] as const) {
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '1 year')",
        [org.id, id],
      );
      people[who] = {
        id,
        sub: `t117-${run}-${who}`,
        email: `t117-${run}-${who}@example.com`,
        name: `T117 ${who}`,
        org,
        role: "owner",
      };
    }
    await addPerson("admin", "admin");
    await addPerson("coord", "coordinator");
    await addPerson("assessor", "assessor");
    await addPerson("learnerB", "learner", B);
  });

  beforeEach(() => {
    docs.certificateDownloadLimiter.reset();
    verify.verificationLimiter.reset();
  });

  afterAll(async () => {
    storageConfig.setFileStorageForTests(undefined);
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t117-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
    await rm(dir, { recursive: true, force: true });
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
            AND p.proname IN ('certificate_download_allowed', 'certificate_download',
                              'record_certificate_document', 'verify_certificate')
          ORDER BY p.proname`,
      );
      expect(rows.map((r) => r.proname)).toEqual([
        "certificate_download",
        "certificate_download_allowed",
        "record_certificate_document",
        "verify_certificate",
      ]);
      for (const r of rows) {
        expect(r, r.proname).toMatchObject({
          owner: "credentialtrack_rls",
          prosecdef: true,
          proconfig: ["search_path=pg_catalog"],
        });
        expect(r.acl, r.proname).not.toMatch(/(^|[{,])=X/);
      }
      expect(Object.fromEntries(rows.map((r) => [r.proname, r.app]))).toEqual({
        certificate_download: true,
        certificate_download_allowed: false,
        record_certificate_document: true,
        verify_certificate: true,
      });
    });

    it("certificate_documents: forced RLS; the app role has NO privilege; the helper role cannot change rows", async () => {
      const { rows } = await q(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
          WHERE oid = 'public.certificate_documents'::regclass`,
      );
      expect(rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const privileges = await q(
        `SELECT r, p, has_table_privilege(r, 'public.certificate_documents', p) AS has
           FROM unnest(ARRAY['credentialtrack_app', 'credentialtrack_rls']) r,
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES',
                             'TRIGGER']) p`,
      );
      const has = Object.fromEntries(privileges.rows.map((x) => [`${x.r}:${x.p}`, x.has]));
      for (const p of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        expect(has[`credentialtrack_app:${p}`], p).toBe(false);
      }
      expect(has["credentialtrack_rls:SELECT"]).toBe(true);
      expect(has["credentialtrack_rls:INSERT"]).toBe(true);
      expect(has["credentialtrack_rls:UPDATE"]).toBe(false);
      expect(has["credentialtrack_rls:DELETE"]).toBe(false);
      // Columns too (no column-level SELECT on the key).
      const col = await q(
        "SELECT has_column_privilege('credentialtrack_app', 'public.certificate_documents', 'storage_key', 'SELECT') AS c",
      );
      expect(col.rows[0].c).toBe(false);
      // Direct access as the app role fails.
      const c = await certified();
      await docs.downloadCertificate(actor("coord"), c.id, storage);
      await expect(
        asApp("owner", (db) => db.query("SELECT storage_key FROM certificate_documents")),
      ).rejects.toMatchObject({ code: "42501" });
      // The helper role itself cannot change or delete a document row.
      for (const stmt of [
        "UPDATE certificate_documents SET sha256 = repeat('0', 64)",
        "DELETE FROM certificate_documents",
      ]) {
        await q("BEGIN");
        await q("SET LOCAL ROLE credentialtrack_rls");
        await expect(q(stmt)).rejects.toMatchObject({ code: "42501" });
        await q("ROLLBACK");
      }
    });

    it("constraints: one document per certificate in the SAME organization; key, hash and size formats", async () => {
      const c = await certified();
      const insert = (org: string, key: string, hash = "a".repeat(64), size = 100) =>
        q(
          `INSERT INTO certificate_documents (certificate_id, organization_id, storage_key, sha256, size_bytes)
           VALUES ($1,$2,$3,$4,$5)`,
          [c.id, org, key, hash, size],
        );
      const key = `${A.id}/${randomUUID()}`;
      await expect(insert(B.id, `${B.id}/${randomUUID()}`)).rejects.toMatchObject({
        code: "23503",
        constraint: "certificate_documents_certificate_fk",
      });
      await expect(insert(A.id, `${A.id}/../x`)).rejects.toMatchObject({
        constraint: "certificate_documents_storage_key_format",
      });
      await expect(insert(A.id, key, "XYZ")).rejects.toMatchObject({
        constraint: "certificate_documents_sha256_format",
      });
      await expect(insert(A.id, key, "a".repeat(64), 0)).rejects.toMatchObject({
        constraint: "certificate_documents_size",
      });
      await expect(insert(A.id, key, "a".repeat(64), 2 * 1024 * 1024)).rejects.toMatchObject({
        constraint: "certificate_documents_size",
      });
      await insert(A.id, key);
      await expect(insert(A.id, `${A.id}/${randomUUID()}`)).rejects.toMatchObject({
        code: "23505",
      });
      await q("DELETE FROM certificate_documents WHERE certificate_id = $1", [c.id]);
    });
  });

  // ---------------------------------------------------------------- who may download
  describe("download permissions (app.certificate_download)", () => {
    it("managers and the learner get the certificate; assessors, other learners and other organizations get nothing", async () => {
      const c = await certified();
      await addPerson(`other-${c.who}`, "learner");
      for (const who of ["owner", "admin", "coord", c.who]) {
        const rows = await downloadRow(who, c.id);
        expect(rows, who).toHaveLength(1);
        expect(rows[0], who).toMatchObject({
          certificate_number: c.number,
          certificate_title: "Certificate of Clinical Competence",
          holder_name: people[c.who].name,
          organization_name: "T117 Organization A",
          state: "valid",
          storage_key: null,
        });
      }
      for (const who of ["assessor", `other-${c.who}`, "ownerB", "learnerB"]) {
        expect(await downloadRow(who, c.id), who).toEqual([]);
      }
      // Another organization's owner naming organization A without a session there: nothing.
      expect(await downloadRow("ownerB", c.id, A.id)).toEqual([]);
      // No session at all: nothing.
      expect(
        await asApp(null, (db) =>
          db
            .query("SELECT * FROM app.certificate_download($1, $2)", [A.id, c.id])
            .then((r) => r.rows),
        ),
      ).toEqual([]);
    });

    it("revoked: managers may still download, the learner may not; expired: both may", async () => {
      const r = await certified();
      await revoke(r.id);
      for (const who of ["owner", "admin", "coord"]) {
        expect((await downloadRow(who, r.id))[0]?.state, who).toBe("revoked");
      }
      expect(await downloadRow(r.who, r.id)).toEqual([]);
      expect(await downloadRow("assessor", r.id)).toEqual([]);

      const x = await certified();
      await expire(x.id);
      for (const who of ["owner", "coord", x.who]) {
        expect((await downloadRow(who, x.id))[0]?.state, who).toBe("expired");
      }
      expect(await downloadRow("assessor", x.id)).toEqual([]);
    });

    it("a learner whose membership is disabled cannot download", async () => {
      const c = await certified();
      const setStatus = async (status: string) => {
        await q("BEGIN");
        await q("SET LOCAL session_replication_role = replica");
        await q("UPDATE memberships SET status = $2 WHERE user_id = $1", [
          people[c.who].id,
          status,
        ]);
        await q("COMMIT");
      };
      await setStatus("disabled");
      expect(await downloadRow(c.who, c.id)).toEqual([]);
      await setStatus("active");
      expect(await downloadRow(c.who, c.id)).toHaveLength(1);
    });

    it("the verification code is returned only while no document exists (to generate it)", async () => {
      const c = await certified();
      const before = await downloadRow("coord", c.id);
      expect(before[0].verification_code).toBe(c.code);
      await docs.downloadCertificate(actor("coord"), c.id, storage);
      const after = await downloadRow("coord", c.id);
      expect(after[0].verification_code).toBeNull();
      expect(after[0].storage_key).toMatch(new RegExp(`^${A.id}/`));
    });
  });

  // ---------------------------------------------------------------- generation and storage
  describe("PDF generation and storage (downloadCertificate)", () => {
    it("first download generates, records and stores the PDF; later downloads reuse it unchanged", async () => {
      const c = await certified();
      const first = await docs.downloadCertificate(actor(c.who), c.id, storage);
      expect(first.ok).toBe(true);
      const [doc] = await documentOf(c.id);
      expect(doc).toMatchObject({
        organization_id: A.id,
        created_by_user_id: people[c.who].id,
      });
      expect(doc.storage_key).toMatch(
        new RegExp(`^${A.id}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`),
      );
      // The stored object is exactly the recorded PDF.
      const head = await storage.head("files", doc.storage_key);
      expect(head?.sizeBytes).toBe(doc.size_bytes);
      const stored = await storage.readRange("files", doc.storage_key, 0, doc.size_bytes);
      expect(sha(stored)).toBe(doc.sha256);
      expect(Buffer.from(stored.slice(0, 5)).toString()).toBe("%PDF-");

      // The link serves the same bytes, as an attachment named after the number.
      if (!first.ok) throw new Error("unreachable");
      expect(first.link.url).not.toContain(doc.storage_key);
      expect(first.link.url).not.toContain(c.code);
      const served = await fetchLink(first.link.url);
      expect(served.res.status).toBe(200);
      expect(served.res.headers.get("content-type")).toBe("application/pdf");
      expect(served.res.headers.get("content-disposition")).toContain(
        `certificate-${c.number}.pdf`,
      );
      expect(sha(served.bytes)).toBe(doc.sha256);

      // Later downloads (any allowed person) reuse the same document.
      for (const who of ["coord", "owner", c.who]) {
        expect((await docs.downloadCertificate(actor(who), c.id, storage)).ok).toBe(true);
      }
      const again = await documentOf(c.id);
      expect(again).toHaveLength(1);
      expect(again[0]).toEqual(doc);
      expect(sha(await storage.readRange("files", doc.storage_key, 0, doc.size_bytes))).toBe(
        doc.sha256,
      );
    });

    it("audit: document_created once, downloaded each time, denied refusals - never the code, key or link", async () => {
      const c = await certified();
      const first = await docs.downloadCertificate(actor(c.who), c.id, storage);
      await docs.downloadCertificate(actor("coord"), c.id, storage);
      const denied = await docs.downloadCertificate(actor("assessor"), c.id, storage);
      expect(denied).toEqual({ ok: false });
      const events = await auditOf(c.id);
      expect(events.map((e) => e.action)).toEqual(
        expect.arrayContaining([
          "certificate.document_created",
          "certificate.downloaded",
          "certificate.download_denied",
        ]),
      );
      expect(events.filter((e) => e.action === "certificate.document_created")).toHaveLength(1);
      const downloaded = events.filter((e) => e.action === "certificate.downloaded");
      expect(downloaded.map((e) => [e.actor_user_id, e.details.generated])).toEqual([
        [people[c.who].id, true],
        [people.coord.id, false],
      ]);
      expect(downloaded[0].details).toEqual({
        outcome: "granted",
        role: "learner",
        certificateNumber: c.number,
        state: "valid",
        generated: true,
      });
      const deniedEvent = events.find((e) => e.action === "certificate.download_denied");
      expect(deniedEvent).toMatchObject({
        actor_user_id: people.assessor.id,
        details: { outcome: "not-available", role: "assessor" },
      });
      // Nothing secret anywhere in the organization's audit trail.
      const [doc] = await documentOf(c.id);
      const all = JSON.stringify(
        (await q("SELECT * FROM audit_events WHERE organization_id = $1", [A.id])).rows,
      );
      expect(all).not.toContain(c.code);
      expect(all).not.toContain(c.code.replace(/-/g, ""));
      expect(all).not.toContain(doc.storage_key);
      if (!first.ok) throw new Error("unreachable");
      expect(all).not.toContain(first.link.url.split("/api/files/local/")[1]);
    });

    it("refusals look alike and create nothing: assessor, other learner, other organization, revoked for the learner, unknown id", async () => {
      const c = await certified();
      await addPerson(`other2-${c.who}`, "learner");
      for (const [who, id] of [
        ["assessor", c.id],
        [`other2-${c.who}`, c.id],
        ["ownerB", c.id],
        ["learnerB", c.id],
        ["coord", randomUUID()],
        ["coord", "not-a-uuid"],
      ] as const) {
        expect(await docs.downloadCertificate(actor(who), id, storage), who).toEqual({
          ok: false,
        });
      }
      expect(await documentOf(c.id)).toEqual([]);
      const r = await certified();
      await revoke(r.id);
      expect(await docs.downloadCertificate(actor(r.who), r.id, storage)).toEqual({ ok: false });
      expect(await documentOf(r.id)).toEqual([]);
      // A manager may still download the revoked certificate (record keeping).
      expect((await docs.downloadCertificate(actor("admin"), r.id, storage)).ok).toBe(true);
      expect(await documentOf(r.id)).toHaveLength(1);
    });

    it("atomic: if storing the PDF fails, no document row and no audit event remain", async () => {
      const c = await certified();
      const failing = Object.create(storage) as typeof storage;
      failing.put = async () => {
        throw new Error("storage down");
      };
      await expect(docs.downloadCertificate(actor("coord"), c.id, failing)).rejects.toThrow(
        "storage down",
      );
      expect(await documentOf(c.id)).toEqual([]);
      // Only the issuance event: no document_created, no downloaded.
      expect((await auditOf(c.id)).map((e) => e.action)).toEqual(["certificate.issued"]);
      // And it works once storage is back.
      expect((await docs.downloadCertificate(actor("coord"), c.id, storage)).ok).toBe(true);
      expect(await documentOf(c.id)).toHaveLength(1);
    });

    it("no storage configured: a clear 'unavailable' error, nothing recorded", async () => {
      const c = await certified();
      await expect(docs.downloadCertificate(actor("coord"), c.id, null)).rejects.toMatchObject({
        name: "UnavailableError",
      });
      expect(await documentOf(c.id)).toEqual([]);
    });

    it("race: two simultaneous first downloads record ONE document; the second waits and reuses it", async () => {
      const c = await certified();
      const s1 = await session("coord");
      const s2 = await session(c.who);
      try {
        const r1 = await s1.c.query(
          "SELECT * FROM app.record_certificate_document($1, $2, $3, 1000)",
          [A.id, c.id, "1".repeat(64)],
        );
        expect(r1.rows[0].created).toBe(true);
        const pending = s2.c.query(
          "SELECT * FROM app.record_certificate_document($1, $2, $3, 2000)",
          [A.id, c.id, "2".repeat(64)],
        );
        await blockedOnLock(s2.pid);
        await s1.commit();
        const r2 = await pending;
        expect(r2.rows).toEqual([{ storage_key: r1.rows[0].storage_key, created: false }]);
        await s2.commit();
      } finally {
        await s1.end();
        await s2.end();
      }
      const rows = await documentOf(c.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ sha256: "1".repeat(64), size_bytes: 1000 });
      expect(
        (await auditOf(c.id)).filter((e) => e.action === "certificate.document_created"),
      ).toHaveLength(1);
    });

    it("race through the service: parallel first downloads all succeed with one stored document", async () => {
      const c = await certified();
      const results = await Promise.all(
        ["coord", "owner", "admin", c.who].map((who) =>
          docs.downloadCertificate(actor(who), c.id, storage),
        ),
      );
      expect(results.every((r) => r.ok)).toBe(true);
      const rows = await documentOf(c.id);
      expect(rows).toHaveLength(1);
      const stored = await storage.readRange("files", rows[0].storage_key, 0, rows[0].size_bytes);
      expect(sha(stored)).toBe(rows[0].sha256);
      const events = await auditOf(c.id);
      expect(events.filter((e) => e.action === "certificate.document_created")).toHaveLength(1);
      expect(
        events.filter((e) => e.action === "certificate.downloaded" && e.details.generated),
      ).toHaveLength(1);
    });

    it("record_certificate_document re-checks access and validates its input", async () => {
      const c = await certified();
      const call = (who: string, hash: string, size: number) =>
        asApp(who, (db) =>
          db
            .query("SELECT * FROM app.record_certificate_document($1, $2, $3, $4)", [
              A.id,
              c.id,
              hash,
              size,
            ])
            .then((r) => r.rows),
        );
      expect(await call("assessor", "a".repeat(64), 10)).toEqual([]);
      await expect(call("coord", "not-a-hash", 10)).rejects.toMatchObject({ code: "23514" });
      await expect(call("coord", "a".repeat(64), 0)).rejects.toMatchObject({ code: "23514" });
      expect(await documentOf(c.id)).toEqual([]);
    });

    it("the PDF shows the holder's name and organization; unsupported characters become '?'", async () => {
      const c = await certified("Zoë Ňováková 李");
      const result = await docs.downloadCertificate(actor("coord"), c.id, storage);
      expect(result.ok).toBe(true);
      const [doc] = await documentOf(c.id);
      expect(doc.size_bytes).toBeGreaterThan(1000);
      expect(doc.size_bytes).toBeLessThanOrEqual(1024 * 1024);
      // Regenerating from the same data gives the same bytes (deterministic document).
      const { renderCertificatePdf } = await import("@/server/training/certificate-pdf");
      const row = (
        await q(
          "SELECT certificate_number, title, issued_at, expires_at FROM certificates WHERE id = $1",
          [c.id],
        )
      ).rows[0];
      const again = await renderCertificatePdf({
        number: row.certificate_number,
        title: row.title,
        holderName: "Zoë Ňováková 李",
        organizationName: "T117 Organization A",
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
        verificationCode: c.code,
        verificationUrl: docs.verificationUrl(c.code),
      });
      expect(sha(again)).toBe(doc.sha256);
    });
  });

  // ---------------------------------------------------------------- download route
  describe("GET /org/{slug}/certificates/{id}/download", () => {
    it("redirects allowed people to a short-lived link (no-store, no-referrer, no key or code)", async () => {
      const c = await certified();
      const res = await callRoute(c.who, c.id);
      expect(res.status).toBe(302);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      const location = res.headers.get("location")!;
      expect(location).toMatch(/^http:\/\/localhost:3000\/api\/files\/local\//);
      const [doc] = await documentOf(c.id);
      expect(location).not.toContain(doc.storage_key);
      expect(location).not.toContain(c.code);
      expect(location).not.toContain(c.id);
      const served = await fetchLink(new URL(location).pathname);
      expect(served.res.status).toBe(200);
      expect(sha(served.bytes)).toBe(doc.sha256);
    });

    it("refusals: 401 signed out; 404 alike for assessor, other organization, unknown, malformed and revoked-for-learner", async () => {
      const c = await certified();
      expect((await callRoute(null, c.id)).status).toBe(401);
      const r = await certified();
      await revoke(r.id);
      const cases: [string, string, string][] = [
        ["assessor", c.id, A.slug],
        ["ownerB", c.id, B.slug],
        ["ownerB", c.id, A.slug],
        ["coord", randomUUID(), A.slug],
        ["coord", "../../etc", A.slug],
        [r.who, r.id, A.slug],
      ];
      const bodies = new Set<string>();
      for (const [who, id, slug] of cases) {
        const res = await callRoute(who, id, slug);
        expect(res.status, `${who} ${slug}`).toBe(404);
        expect(res.headers.get("cache-control")).toBe("no-store");
        bodies.add(await res.text());
      }
      expect(bodies.size).toBe(1);
      expect((await callRoute("coord", r.id)).status).toBe(302);
    });

    it("rate limited per user (429), other users unaffected", async () => {
      const c = await certified();
      for (let i = 0; i < docs.CERTIFICATE_DOWNLOAD_LIMIT.max; i++) {
        expect(docs.certificateDownloadLimiter.take(people[c.who].id)).toBe(true);
      }
      const res = await callRoute(c.who, c.id);
      expect(res.status).toBe(429);
      expect((await callRoute("coord", c.id)).status).toBe(302);
    });
  });

  // ---------------------------------------------------------------- public verification
  describe("public verification (app.verify_certificate)", () => {
    const verifyAsApp = (code: string | null) =>
      asApp(null, (db) =>
        db.query("SELECT * FROM app.verify_certificate($1)", [code]).then((r) => r.rows),
      );

    it("anyone (no session) gets the state and ONLY the minimum details", async () => {
      const c = await certified();
      const rows = await verifyAsApp(c.code);
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]).sort()).toEqual(
        [
          "certificate_number",
          "certificate_title",
          "expires_at",
          "holder_name",
          "issued_at",
          "organization_name",
          "revoked_at",
          "state",
        ].sort(),
      );
      expect(rows[0]).toMatchObject({
        state: "valid",
        certificate_number: c.number,
        certificate_title: "Certificate of Clinical Competence",
        holder_name: people[c.who].name,
        organization_name: "T117 Organization A",
        revoked_at: null,
      });
      const text = JSON.stringify(rows);
      for (const secret of [c.id, c.e, people[c.who].id, people[c.who].email, A.id, c.code]) {
        expect(text).not.toContain(secret);
      }
    });

    it("accepts lower case, no dashes and spaces; malformed, unknown and NULL codes get no rows", async () => {
      const c = await certified();
      for (const variant of [
        c.code.toLowerCase(),
        c.code.replace(/-/g, ""),
        ` ${c.code.replace(/-/g, " ")} `,
      ]) {
        expect(await verifyAsApp(variant), variant).toHaveLength(1);
      }
      for (const bad of [
        null,
        "",
        "0000-0000-0000-0000-0000-0000",
        c.code.slice(0, -1),
        `${c.code}0`,
        c.code.replace(/[0-9A-F]$/, "G"),
        "%",
        "x".repeat(1000),
        `${c.code}' OR '1'='1`,
      ]) {
        expect(await verifyAsApp(bad), String(bad).slice(0, 40)).toEqual([]);
      }
    });

    it("revoked and expired certificates report their state (revocation date, never the reason)", async () => {
      const r = await certified();
      await revoke(r.id);
      const [revoked] = await verifyAsApp(r.code);
      expect(revoked.state).toBe("revoked");
      expect(revoked.revoked_at).not.toBeNull();
      expect(JSON.stringify(revoked)).not.toContain("Test revocation");
      const x = await certified();
      await expire(x.id);
      expect((await verifyAsApp(x.code))[0].state).toBe("expired");
    });

    it("the service maps the result and refuses malformed input without a query", async () => {
      const c = await certified();
      const result = await verify.verifyCertificate(c.code.toLowerCase());
      expect(result).toEqual({
        state: "valid",
        number: c.number,
        title: "Certificate of Clinical Competence",
        holderName: people[c.who].name,
        organizationName: "T117 Organization A",
        issuedAt: expect.any(Date),
        expiresAt: expect.any(Date),
        revokedAt: null,
      });
      expect(await verify.verifyCertificate("0000-0000-0000-0000-0000-0000")).toBeNull();
      expect(await verify.verifyCertificate("nonsense")).toBeNull();
    });

    it("the verification answer is the same for every caller (organization context does not matter)", async () => {
      const c = await certified();
      const anonymous = await verifyAsApp(c.code);
      const fromB = await asApp("ownerB", (db) =>
        db.query("SELECT * FROM app.verify_certificate($1)", [c.code]).then((r) => r.rows),
      );
      expect(fromB).toEqual(anonymous);
    });
  });
});
